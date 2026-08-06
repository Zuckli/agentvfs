import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  isWithinPrefix,
  normalizeLogicalPath,
  sha256Hex,
  VfsError,
  type AccessContext,
  type VfsNodeMeta,
  type VirtualFileSystem,
} from '@agentvfs/core';
import { FileLeaseStore } from './lease-store.js';
import type {
  CommitReceipt,
  CommittedFileReceipt,
  CommitViewOptions,
  LeaseStore,
  MaterializedView,
  PrepareViewOptions,
  ScratchSyncReport,
  ViewDiffReport,
  ViewGcOptions,
  ViewGcReport,
  ViewLeaseRecord,
  ViewManifestEntry,
} from './types.js';

const DEFAULT_MAX_FILES = 512;
const DEFAULT_MAX_BYTES = 128 * 1024 * 1024; // 128 MiB
const DEFAULT_MAX_SINGLE_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB
const DEFAULT_LEASE_TTL_MS = 3600_000; // 1 hour
const STAGE_CONCURRENCY = 16;
const VIEW_ID_REGEX = /^[a-f0-9]{64}$/;

export interface SandboxViewManagerOptions {
  vfs: VirtualFileSystem;
  /** Host directory where isolated sandbox views (`<viewsRoot>/<viewId>/<generation>`) are materialized. */
  viewsRoot: string;
  /** Optional custom LeaseStore (defaults to durable FileLeaseStore under `<viewsRoot>/.leases`). */
  leaseStore?: LeaseStore;
  /** Default hidden scratch prefixes synced automatically (defaults to all hidden mounts on the VFS). */
  defaultScratchPrefixes?: readonly string[];
}

function digestJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function computeIdentityHash(ctx: AccessContext): string {
  return digestJson([
    ctx.workspaceId,
    ctx.tenantId ?? null,
    ctx.principal.kind,
    ctx.principal.id,
    ctx.scopeId ?? null,
    ctx.rootSessionId ?? ctx.sessionId ?? null,
    [...(ctx.grants ?? [])].sort(),
  ]);
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (!items.length) return;
  let nextIdx = 0;
  let firstError: unknown;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (firstError === undefined) {
        const index = nextIdx;
        nextIdx += 1;
        if (index >= items.length) return;
        try {
          await worker(items[index]!, index);
        } catch (error) {
          firstError ??= error;
          return;
        }
      }
    }),
  );
  if (firstError !== undefined) throw firstError;
}

async function ensureNoSymlinkDir(rootReal: string, relDir: string, mode = 0o700): Promise<string> {
  if (!relDir) return rootReal;
  let cursor = rootReal;
  for (const segment of relDir.split('/')) {
    const next = path.join(cursor, segment);
    const st = await fs.lstat(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (st) {
      if (st.isSymbolicLink()) {
        throw new VfsError(
          'VFS_SYMLINK_FORBIDDEN',
          `Symbolic link encountered in sandbox view path "${relDir}".`,
        );
      }
      if (!st.isDirectory()) {
        throw new VfsError('VFS_NOT_A_DIRECTORY', `Segment "${segment}" is not a directory.`);
      }
    } else {
      await fs.mkdir(next, { mode }).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
        const raced = await fs.lstat(next);
        if (raced.isSymbolicLink() || !raced.isDirectory()) {
          throw new VfsError('VFS_SYMLINK_FORBIDDEN', `Unsafe sandbox directory "${segment}".`);
        }
      });
    }
    const real = await fs.realpath(next);
    if (real !== next) {
      throw new VfsError('VFS_SYMLINK_FORBIDDEN', `Directory "${segment}" escaped view root.`);
    }
    cursor = real;
  }
  return cursor;
}

async function resolveExistingRegularNoFollow(
  rootReal: string,
  logicalPath: string,
): Promise<string> {
  const segments = logicalPath.split('/');
  let cursor = rootReal;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    cursor = path.join(cursor, seg);
    const st = await fs.lstat(cursor).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        throw new VfsError('VFS_NOT_FOUND', `Sandbox file not found: "${logicalPath}".`);
      }
      throw error;
    });
    if (st.isSymbolicLink()) {
      throw new VfsError(
        'VFS_SYMLINK_FORBIDDEN',
        `Symbolic link forbidden at sandbox path "${logicalPath}".`,
      );
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new VfsError('VFS_NOT_A_DIRECTORY', `Parent segment "${seg}" is not a directory.`);
    }
  }
  return cursor;
}

/**
 * Safely read a regular file from a sandbox directory, rejecting symlinks,
 * hardlinks (`nlink !== 1`), size overflow, and concurrent TOCTOU mutation.
 */
async function readSandboxFileVerified(
  rootReal: string,
  logicalPath: string,
  maxBytes: number,
): Promise<Uint8Array> {
  const fullPath = await resolveExistingRegularNoFollow(rootReal, logicalPath);
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(fullPath, fsConstants.O_RDONLY | noFollow);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ELOOP') {
      throw new VfsError('VFS_SYMLINK_FORBIDDEN', `Symbolic link forbidden at "${logicalPath}".`);
    }
    if (err.code === 'ENOENT') {
      throw new VfsError('VFS_NOT_FOUND', `Sandbox file not found: "${logicalPath}".`);
    }
    throw error;
  }

  try {
    const before = await fh.stat();
    if (!before.isFile()) {
      throw new VfsError('VFS_IS_DIRECTORY', `Sandbox path "${logicalPath}" is not a regular file.`);
    }
    if (before.nlink !== 1) {
      throw new VfsError(
        'VFS_HARDLINK_FORBIDDEN',
        `Hardlinked file rejected at sandbox path "${logicalPath}" (nlink=${before.nlink}).`,
      );
    }
    if (before.size > maxBytes) {
      throw new VfsError(
        'VFS_FILE_TOO_LARGE',
        `Sandbox file "${logicalPath}" exceeds single-file limit (${before.size} > ${maxBytes} bytes).`,
      );
    }
    const buf = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < buf.byteLength) {
      const { bytesRead } = await fh.read(buf, offset, buf.byteLength - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await fh.stat();
    if (offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new VfsError(
        'VFS_CONTENT_CHANGED',
        `Sandbox file "${logicalPath}" mutated concurrently during commit read.`,
      );
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } finally {
    await fh.close();
  }
}

interface ScannedWorkTree {
  files: Map<string, { bytes: Uint8Array; sha256: string }>;
  skippedSymlinks: string[];
  skippedHardlinks: string[];
  skippedQuota: string[];
}

async function scanWorkDir(
  workRootReal: string,
  maxSingleFileBytes: number,
  subPrefix = '',
): Promise<ScannedWorkTree> {
  const files = new Map<string, { bytes: Uint8Array; sha256: string }>();
  const skippedSymlinks: string[] = [];
  const skippedHardlinks: string[] = [];
  const skippedQuota: string[] = [];

  const startDir = subPrefix ? path.join(workRootReal, ...subPrefix.split('/')) : workRootReal;
  const startStat = await fs.lstat(startDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!startStat) return { files, skippedSymlinks, skippedHardlinks, skippedQuota };
  if (startStat.isSymbolicLink()) {
    skippedSymlinks.push(subPrefix || '.');
    return { files, skippedSymlinks, skippedHardlinks, skippedQuota };
  }
  if (!startStat.isDirectory()) return { files, skippedSymlinks, skippedHardlinks, skippedQuota };

  const walk = async (dirPath: string, relPrefix: string): Promise<void> => {
    const dirents = await fs.readdir(dirPath, { withFileTypes: true });
    for (const dirent of dirents) {
      if (dirent.name.startsWith('.agentvfs-tmp-')) continue;
      if (!dirent.name || dirent.name === '.' || dirent.name === '..' || dirent.name.length > 255) {
        continue;
      }
      const fullPath = path.join(dirPath, dirent.name);
      const st = await fs.lstat(fullPath).catch(() => null);
      if (!st) continue;
      const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      if (st.isSymbolicLink()) {
        skippedSymlinks.push(rel);
        continue;
      }
      if (st.isDirectory()) {
        await walk(fullPath, rel);
      } else if (st.isFile()) {
        if (st.nlink !== 1) {
          skippedHardlinks.push(rel);
          continue;
        }
        if (st.size > maxSingleFileBytes) {
          skippedQuota.push(rel);
          continue;
        }
        try {
          const bytes = await readSandboxFileVerified(workRootReal, rel, maxSingleFileBytes);
          files.set(rel, { bytes, sha256: sha256Hex(bytes) });
        } catch (error) {
          if (error instanceof VfsError && error.code === 'VFS_SYMLINK_FORBIDDEN') {
            skippedSymlinks.push(rel);
          } else if (error instanceof VfsError && error.code === 'VFS_HARDLINK_FORBIDDEN') {
            skippedHardlinks.push(rel);
          } else if (error instanceof VfsError && error.code === 'VFS_FILE_TOO_LARGE') {
            skippedQuota.push(rel);
          } else {
            throw error;
          }
        }
      }
    }
  };

  await walk(startDir, subPrefix);
  return { files, skippedSymlinks, skippedHardlinks, skippedQuota };
}

/**
 * Manages the full sandbox projection lifecycle:
 * `prepareView -> (untrusted execution) -> diffView -> commitView -> releaseView -> gcViews`.
 */
export class SandboxViewManager {
  private readonly vfs: VirtualFileSystem;
  private readonly viewsRoot: string;
  private readonly leaseStore: LeaseStore;
  private readonly defaultScratchPrefixes: readonly string[];

  constructor(options: SandboxViewManagerOptions) {
    this.vfs = options.vfs;
    this.viewsRoot = path.resolve(options.viewsRoot);
    this.leaseStore =
      options.leaseStore ?? new FileLeaseStore(path.join(this.viewsRoot, '.leases'));
    this.defaultScratchPrefixes =
      options.defaultScratchPrefixes ??
      this.vfs
        .listMounts()
        .filter((mount) => mount.hidden && mount.prefix)
        .map((mount) => mount.prefix);
  }

  private async ensureViewsRoot(): Promise<string> {
    await fs.mkdir(this.viewsRoot, { recursive: true, mode: 0o700 });
    const st = await fs.lstat(this.viewsRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new VfsError('VFS_SYMLINK_FORBIDDEN', 'Sandbox views root must be a real directory.');
    }
    return fs.realpath(this.viewsRoot);
  }

  private matchesScratchPrefix(logicalPath: string, scratchPrefixes: readonly string[]): boolean {
    return scratchPrefixes.some((prefix) => isWithinPrefix(logicalPath, prefix));
  }

  private async authorizeActiveLease(
    ctx: AccessContext,
    viewId: string,
    lease: string,
    reverifyManifestAcls: boolean,
  ): Promise<ViewLeaseRecord> {
    if (!VIEW_ID_REGEX.test(viewId)) {
      throw new VfsError('VFS_INVALID_PATH', 'Invalid sandbox viewId.');
    }
    const record = await this.leaseStore.get(viewId);
    if (!record || record.workspaceId !== ctx.workspaceId) {
      throw new VfsError('VFS_LEASE_EXPIRED', 'Sandbox view lease not found.');
    }
    if (record.identityHash !== computeIdentityHash(ctx)) {
      throw new VfsError(
        'VFS_PERMISSION_DENIED',
        'AccessContext does not match the lease owner identity.',
      );
    }
    if (record.released || record.lease !== lease || Date.parse(record.expiresAt) <= Date.now()) {
      throw new VfsError('VFS_LEASE_EXPIRED', 'Sandbox view lease is expired or already released.');
    }
    if (reverifyManifestAcls) {
      for (const item of record.manifest) {
        if (item.isScratch) continue;
        await this.vfs.resolveById(ctx, item.stableId);
      }
    }
    return record;
  }

  async prepareView(
    ctx: AccessContext,
    options: PrepareViewOptions = {},
  ): Promise<MaterializedView> {
    const mode = options.mode ?? 'split-ro-work';
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    const reuseReleasedGeneration = options.reuseReleasedGeneration ?? true;
    const scratchPrefixes = [
      ...new Set(
        (options.scratchPrefixes ?? this.defaultScratchPrefixes).map((p) =>
          normalizeLogicalPath(p, { allowRoot: false }),
        ),
      ),
    ].sort();

    // 1. Collect formal authorized file nodes.
    const formalMetas: VfsNodeMeta[] = [];
    if (options.fileIds !== undefined) {
      const uniqueIds = [...new Set(options.fileIds)].sort();
      if (uniqueIds.length > maxFiles) {
        throw new VfsError(
          'VFS_QUOTA_EXCEEDED',
          `Requested file count exceeds view limit (${uniqueIds.length} > ${maxFiles}).`,
        );
      }
      for (const id of uniqueIds) {
        const meta = await this.vfs.resolveById(ctx, id);
        if (meta.kind !== 'file') continue;
        formalMetas.push(meta);
      }
    } else if (options.paths !== undefined) {
      const seenPaths = new Set<string>();
      for (const rawPath of options.paths) {
        const items = await this.vfs.walkFiles(ctx, rawPath, { maxFiles });
        for (const item of items) {
          if (!seenPaths.has(item.logicalPath)) {
            seenPaths.add(item.logicalPath);
            formalMetas.push(item);
          }
        }
      }
    } else {
      formalMetas.push(...(await this.vfs.walkFiles(ctx, '', { includeHidden: false, maxFiles })));
    }

    // 2. Collect scratch files under configured scratchPrefixes.
    const scratchMetas: VfsNodeMeta[] = [];
    for (const prefix of scratchPrefixes) {
      try {
        const items = await this.vfs.walkFiles(ctx, prefix, { includeHidden: true, maxFiles });
        scratchMetas.push(...items);
      } catch (error) {
        if (!(error instanceof VfsError) || error.code !== 'VFS_NOT_FOUND') throw error;
      }
    }

    // 3. Read verified bytes, deduplicate paths, enforce quotas, and build baseline manifest.
    const seenLogicalPaths = new Set<string>();
    const manifest: ViewManifestEntry[] = [];
    const materializedPayloads: Array<{ entry: ViewManifestEntry; bytes: Uint8Array }> = [];
    let totalBytes = 0;

    const allCandidates: Array<{ meta: VfsNodeMeta; isScratch: boolean }> = [
      ...formalMetas.map((meta) => ({
        meta,
        isScratch: this.matchesScratchPrefix(meta.logicalPath, scratchPrefixes),
      })),
      ...scratchMetas.map((meta) => ({ meta, isScratch: true })),
    ];

    allCandidates.sort((a, b) => a.meta.logicalPath.localeCompare(b.meta.logicalPath));

    for (const { meta, isScratch } of allCandidates) {
      if (seenLogicalPaths.has(meta.logicalPath)) {
        // Explicit duplicate fileIds pointing to colliding logical paths across layers.
        if (options.fileIds !== undefined) {
          throw new VfsError(
            'VFS_PATH_AMBIGUOUS',
            `Multiple selected files map to the same logical path "${meta.logicalPath}".`,
          );
        }
        continue;
      }
      seenLogicalPaths.add(meta.logicalPath);
      if (manifest.length >= maxFiles) {
        throw new VfsError(
          'VFS_QUOTA_EXCEEDED',
          `Sandbox view file count exceeds limit (${maxFiles}).`,
        );
      }
      const { bytes, meta: freshMeta } = await this.vfs.read(ctx, { fileId: meta.stableId });
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes) {
        throw new VfsError(
          'VFS_QUOTA_EXCEEDED',
          `Sandbox view total size exceeds limit (${totalBytes} > ${maxBytes} bytes).`,
        );
      }
      const sha = sha256Hex(bytes);
      const entry: ViewManifestEntry = {
        logicalPath: freshMeta.logicalPath,
        stableId: freshMeta.stableId,
        mountId: freshMeta.mountId,
        layerId: freshMeta.layerId,
        etag: freshMeta.etag ?? `sha256:${sha}`,
        sha256: sha,
        bytes: bytes.byteLength,
        readonly: freshMeta.readonly,
        isScratch,
      };
      manifest.push(entry);
      materializedPayloads.push({ entry, bytes });
    }

    const identityHash = computeIdentityHash(ctx);
    const viewId = digestJson([identityHash, manifest, scratchPrefixes, mode]);

    // Fast precheck before doing disk staging.
    const precheck = await this.leaseStore.get(viewId);
    if (precheck && !precheck.released && Date.parse(precheck.expiresAt) > Date.now()) {
      throw new VfsError('VFS_VIEW_BUSY', 'An active lease already holds this sandbox view.');
    }

    const viewsRootReal = await this.ensureViewsRoot();
    const viewParent = await ensureNoSymlinkDir(viewsRootReal, viewId, 0o700);
    const stagingRoot = path.join(viewParent, `.staging-${randomUUID()}`);
    await fs.mkdir(stagingRoot, { mode: 0o700 });
    const stagingReal = await fs.realpath(stagingRoot);

    let stagingPlaced = false;
    let generation!: string;
    let viewRoot!: string;

    try {
      const workStaging = await ensureNoSymlinkDir(stagingReal, 'work', 0o700);
      const sourceStaging =
        mode === 'split-ro-work'
          ? await ensureNoSymlinkDir(stagingReal, 'source', 0o700)
          : undefined;

      // Ensure every configured scratch prefix directory exists in workDir even when empty.
      for (const prefix of scratchPrefixes) {
        await ensureNoSymlinkDir(workStaging, prefix, 0o700);
      }

      // Materialize files concurrently with strict no-symlink parent creation.
      await runWithConcurrency(materializedPayloads, STAGE_CONCURRENCY, async ({ entry, bytes }) => {
        const relParts = entry.logicalPath.split('/');
        const fileName = relParts.pop()!;
        const parentRel = relParts.join('/');

        const workParent = await ensureNoSymlinkDir(workStaging, parentRel, 0o700);
        await fs.writeFile(path.join(workParent, fileName), bytes, { flag: 'wx', mode: 0o600 });

        if (sourceStaging && !entry.isScratch) {
          const sourceParent = await ensureNoSymlinkDir(sourceStaging, parentRel, 0o700);
          await fs.writeFile(path.join(sourceParent, fileName), bytes, { flag: 'wx', mode: 0o400 });
        }
      });

      await this.leaseStore.withViewLock(viewId, async () => {
        const previous = await this.leaseStore.get(viewId);
        if (previous && !previous.released && Date.parse(previous.expiresAt) > Date.now()) {
          throw new VfsError('VFS_VIEW_BUSY', 'An active lease already holds this sandbox view.');
        }

        // Rotate generation after abnormal expiry so late container writes cannot poison a fresh lease.
        const shouldReuse = previous?.released === true && reuseReleasedGeneration;
        generation = shouldReuse ? previous.generation : randomUUID();
        viewRoot = path.join(viewParent, generation);

        if (shouldReuse) {
          await fs.mkdir(viewRoot, { recursive: true, mode: 0o700 });
          const existingEntries = await fs.readdir(viewRoot);
          await Promise.all(
            existingEntries.map((name) =>
              fs.rm(path.join(viewRoot, name), { recursive: true, force: true }),
            ),
          );
          const stagedEntries = await fs.readdir(stagingReal);
          await Promise.all(
            stagedEntries.map((name) =>
              fs.rename(path.join(stagingReal, name), path.join(viewRoot, name)),
            ),
          );
          await fs.rmdir(stagingReal);
          stagingPlaced = true;
        } else {
          await fs.rename(stagingReal, viewRoot);
          stagingPlaced = true;
        }

        const nowIso = new Date().toISOString();
        const expiresAt = new Date(Date.now() + leaseTtlMs).toISOString();
        const lease = randomUUID();

        await this.leaseStore.upsert({
          viewId,
          workspaceId: ctx.workspaceId,
          identityHash,
          generation,
          lease,
          mode,
          manifest,
          scratchPrefixes,
          released: false,
          createdAt: previous?.createdAt ?? nowIso,
          expiresAt,
          updatedAt: nowIso,
        });
      });
    } finally {
      if (!stagingPlaced) {
        await fs.rm(stagingReal, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    const stored = (await this.leaseStore.get(viewId))!;
    const workDir = path.join(viewRoot, 'work');
    const sourceDir = mode === 'split-ro-work' ? path.join(viewRoot, 'source') : workDir;

    return {
      contractVersion: 'agentvfs-sandbox.v1',
      viewId,
      generation: stored.generation,
      lease: stored.lease,
      expiresAt: stored.expiresAt,
      mode,
      viewRoot,
      sourceDir,
      workDir,
      manifest: stored.manifest,
      scratchPrefixes: stored.scratchPrefixes,
    };
  }

  async diffView(
    ctx: AccessContext,
    viewId: string,
    lease: string,
    options: { maxSingleFileBytes?: number } = {},
  ): Promise<ViewDiffReport> {
    const record = await this.authorizeActiveLease(ctx, viewId, lease, false);
    const viewsRootReal = await this.ensureViewsRoot();
    const workRootReal = await fs.realpath(path.join(viewsRootReal, record.viewId, record.generation, 'work'));
    const scanned = await scanWorkDir(
      workRootReal,
      options.maxSingleFileBytes ?? DEFAULT_MAX_SINGLE_FILE_BYTES,
    );

    const baselineMap = new Map(record.manifest.map((item) => [item.logicalPath, item]));
    const formal = { created: [] as string[], modified: [] as string[], deleted: [] as string[] };
    const scratch = { created: [] as string[], modified: [] as string[], deleted: [] as string[] };

    for (const [relPath, observed] of scanned.files.entries()) {
      const isScratch = this.matchesScratchPrefix(relPath, record.scratchPrefixes);
      const bucket = isScratch ? scratch : formal;
      const base = baselineMap.get(relPath);
      if (!base) {
        bucket.created.push(relPath);
      } else if (base.sha256 !== observed.sha256) {
        bucket.modified.push(relPath);
      }
    }

    for (const base of record.manifest) {
      if (!scanned.files.has(base.logicalPath)) {
        const bucket = base.isScratch ? scratch : formal;
        bucket.deleted.push(base.logicalPath);
      }
    }

    for (const bucket of [formal, scratch]) {
      bucket.created.sort();
      bucket.modified.sort();
      bucket.deleted.sort();
    }

    return {
      viewId: record.viewId,
      formal,
      scratch,
      skippedSymlinks: scanned.skippedSymlinks.sort(),
      skippedHardlinks: scanned.skippedHardlinks.sort(),
      skippedQuota: scanned.skippedQuota.sort(),
    };
  }

  async commitView(ctx: AccessContext, options: CommitViewOptions): Promise<CommitReceipt> {
    const maxSingleFileBytes = options.maxSingleFileBytes ?? DEFAULT_MAX_SINGLE_FILE_BYTES;
    const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_BYTES;
    const syncScratch = options.syncScratch ?? true;
    const retainOnFailure = options.retainOnFailure ?? true;

    return this.leaseStore.withViewLock(options.viewId, async () => {
      const record = await this.authorizeActiveLease(ctx, options.viewId, options.lease, true);
      const viewsRootReal = await this.ensureViewsRoot();
      const workRootReal = await fs.realpath(
        path.join(viewsRootReal, record.viewId, record.generation, 'work'),
      );

      // Channel A: Scratch incremental sync (runs even on non-zero exit when retainOnFailure is true).
      const scratchReport: ScratchSyncReport = {
        written: [],
        deleted: [],
        skippedConcurrentDeletes: [],
        skippedSymlinks: [],
        skippedHardlinks: [],
        skippedQuota: [],
      };

      const shouldSyncScratch =
        syncScratch &&
        record.scratchPrefixes.length > 0 &&
        (options.commandExitCode === undefined || options.commandExitCode === 0 || retainOnFailure);

      if (shouldSyncScratch) {
        const scratchBaselines = new Map(
          record.manifest
            .filter((item) => item.isScratch)
            .map((item) => [item.logicalPath, item]),
        );

        const observedScratch = new Map<string, { bytes: Uint8Array; sha256: string }>();
        for (const prefix of record.scratchPrefixes) {
          const scanned = await scanWorkDir(workRootReal, maxSingleFileBytes, prefix);
          scratchReport.skippedSymlinks.push(...scanned.skippedSymlinks);
          scratchReport.skippedHardlinks.push(...scanned.skippedHardlinks);
          scratchReport.skippedQuota.push(...scanned.skippedQuota);
          for (const [rel, data] of scanned.files.entries()) {
            observedScratch.set(rel, data);
          }
        }

        // 1. Delete scratch files removed inside sandbox only if persistent content still matches baseline.
        for (const [logicalPath, base] of scratchBaselines.entries()) {
          if (observedScratch.has(logicalPath)) continue;
          const current = await this.vfs.stat(ctx, logicalPath);
          if (!current || current.kind !== 'file') continue;
          const currentBytes = (await this.vfs.read(ctx, { filePath: logicalPath })).bytes;
          if (sha256Hex(currentBytes) !== base.sha256) {
            scratchReport.skippedConcurrentDeletes.push(logicalPath);
            continue;
          }
          await this.vfs.delete(ctx, logicalPath, { expectedEtag: current.etag });
          scratchReport.deleted.push(logicalPath);
        }

        // 2. Persist newly created or modified scratch files within quotas.
        for (const [logicalPath, observed] of observedScratch.entries()) {
          const base = scratchBaselines.get(logicalPath);
          if (base && base.sha256 === observed.sha256) continue;
          try {
            await this.vfs.write(ctx, { filePath: logicalPath }, observed.bytes);
            scratchReport.written.push(logicalPath);
          } catch (error) {
            if (
              error instanceof VfsError &&
              (error.code === 'VFS_QUOTA_EXCEEDED' || error.code === 'VFS_FILE_TOO_LARGE')
            ) {
              scratchReport.skippedQuota.push(logicalPath);
              continue;
            }
            throw error;
          }
        }

        scratchReport.written.sort();
        scratchReport.deleted.sort();
        scratchReport.skippedConcurrentDeletes.sort();
        scratchReport.skippedSymlinks.sort();
        scratchReport.skippedHardlinks.sort();
        scratchReport.skippedQuota.sort();
      }

      // Channel B: Formal paths two-phase all-or-nothing pre-validation & CAS commit.
      const normalizedPaths = [
        ...new Set(options.paths.map((p) => normalizeLogicalPath(p, { allowRoot: false }))),
      ].sort();

      if (normalizedPaths.length === 0) {
        return {
          viewId: record.viewId,
          generation: record.generation,
          files: [],
          scratch: scratchReport,
        };
      }

      if (options.commandExitCode !== undefined && options.commandExitCode !== 0) {
        throw new VfsError(
          'VFS_PERMISSION_DENIED',
          `Cannot commit formal paths after a non-zero command exit code (${options.commandExitCode}).`,
        );
      }

      for (const logicalPath of normalizedPaths) {
        if (this.matchesScratchPrefix(logicalPath, record.scratchPrefixes)) {
          throw new VfsError(
            'VFS_INVALID_PATH',
            `Scratch path "${logicalPath}" is synced automatically and must not be passed to formal commit paths.`,
          );
        }
      }

      const baselineByPath = new Map(
        record.manifest.filter((item) => !item.isScratch).map((item) => [item.logicalPath, item]),
      );

      // Phase 1: Validate every file and freeze bytes before mutating anything.
      let totalCommitBytes = 0;
      const stagedWrites: Array<{
        logicalPath: string;
        baseline?: ViewManifestEntry;
        bytes: Uint8Array;
        sha256: string;
      }> = [];

      for (const logicalPath of normalizedPaths) {
        const baseline = baselineByPath.get(logicalPath);
        if (baseline?.readonly) {
          throw new VfsError(
            'VFS_READONLY',
            `Cannot commit modifications to read-only file "${logicalPath}".`,
          );
        }

        const bytes = await readSandboxFileVerified(workRootReal, logicalPath, maxSingleFileBytes);
        totalCommitBytes += bytes.byteLength;
        if (totalCommitBytes > maxTotalBytes) {
          throw new VfsError(
            'VFS_QUOTA_EXCEEDED',
            `Committed files exceed total byte budget (${totalCommitBytes} > ${maxTotalBytes} bytes).`,
          );
        }

        if (baseline) {
          const current = await this.vfs.resolveById(ctx, baseline.stableId);
          if (current.etag !== baseline.etag) {
            throw new VfsError(
              'VFS_ETAG_CONFLICT',
              `Formal file "${logicalPath}" changed since view preparation (expected=${baseline.etag}, current=${current.etag ?? 'null'}).`,
            );
          }
        } else {
          const existing = await this.vfs.stat(ctx, logicalPath);
          if (existing) {
            throw new VfsError(
              'VFS_ALREADY_EXISTS',
              `Formal file "${logicalPath}" already exists in workspace and was not part of the view baseline.`,
            );
          }
        }

        stagedWrites.push({
          logicalPath,
          baseline,
          bytes,
          sha256: sha256Hex(bytes),
        });
      }

      // Phase 2: Apply all validated writes via CAS.
      const receipts: CommittedFileReceipt[] = [];
      for (const item of stagedWrites) {
        if (item.baseline && item.baseline.sha256 === item.sha256) {
          receipts.push({
            logicalPath: item.logicalPath,
            stableId: item.baseline.stableId,
            etag: item.baseline.etag,
            bytes: item.bytes.byteLength,
            writeState: 'unchanged',
          });
          continue;
        }

        const written = await this.vfs.write(
          ctx,
          item.baseline ? { fileId: item.baseline.stableId } : { filePath: item.logicalPath },
          item.bytes,
          { expectedEtag: item.baseline ? item.baseline.etag : null },
        );

        receipts.push({
          logicalPath: written.meta.logicalPath,
          stableId: written.meta.stableId,
          etag: written.meta.etag,
          bytes: item.bytes.byteLength,
          writeState: written.created ? 'created' : 'updated',
        });
      }

      return {
        viewId: record.viewId,
        generation: record.generation,
        files: receipts,
        scratch: scratchReport,
      };
    });
  }

  async releaseView(ctx: AccessContext, viewId: string, lease: string): Promise<{ released: boolean }> {
    if (!VIEW_ID_REGEX.test(viewId)) {
      throw new VfsError('VFS_INVALID_PATH', 'Invalid sandbox viewId.');
    }
    const released = await this.leaseStore.release(viewId, computeIdentityHash(ctx), lease);
    return { released };
  }

  async gcViews(options: ViewGcOptions = {}): Promise<ViewGcReport> {
    const expiredGraceMs = options.expiredGraceMs ?? 24 * 3600_000;
    const orphanGraceMs = options.orphanGraceMs ?? 24 * 3600_000;
    const nowMs = options.nowMs ?? Date.now();
    const maxBatch = options.maxBatch ?? 25;

    const viewsRootReal = await this.ensureViewsRoot();
    const cutoffIso = new Date(nowMs - expiredGraceMs).toISOString();
    const expired = await this.leaseStore.listExpired(cutoffIso, maxBatch);

    const removedExpiredIds: string[] = [];
    for (const rec of expired) {
      await this.leaseStore.withViewLock(rec.viewId, async () => {
        const fresh = await this.leaseStore.get(rec.viewId);
        if (!fresh || Date.parse(fresh.expiresAt) >= nowMs - expiredGraceMs) return;
        await fs.rm(path.join(viewsRootReal, fresh.viewId), { recursive: true, force: true });
        removedExpiredIds.push(fresh.viewId);
      });
    }
    if (removedExpiredIds.length > 0) {
      await this.leaseStore.deleteMany(removedExpiredIds);
    }

    // Reclaim crash-orphaned directories not tracked by LeaseStore.
    let removedOrphans = 0;
    const dirents = await fs.readdir(viewsRootReal, { withFileTypes: true }).catch(() => []);
    for (const dirent of dirents) {
      if (removedOrphans >= maxBatch) break;
      if (!dirent.isDirectory() || !VIEW_ID_REGEX.test(dirent.name)) continue;
      const fullPath = path.join(viewsRootReal, dirent.name);
      const st = await fs.lstat(fullPath).catch(() => null);
      if (!st || st.isSymbolicLink() || nowMs - st.mtimeMs < orphanGraceMs) continue;
      await this.leaseStore.withViewLock(dirent.name, async () => {
        const existing = await this.leaseStore.get(dirent.name);
        if (existing) return;
        await fs.rm(fullPath, { recursive: true, force: true });
        removedOrphans += 1;
      });
    }

    return {
      removedExpired: removedExpiredIds.length,
      removedOrphans,
    };
  }
}
