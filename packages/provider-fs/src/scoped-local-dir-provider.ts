import { createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  assertSafeIdentifier,
  etagFromBytes,
  normalizeLogicalPath,
  sniffMimeType,
  VfsError,
  type AccessContext,
  type ProviderCapabilities,
  type ProviderDeleteOptions,
  type ProviderEntry,
  type ProviderReadOptions,
  type ProviderWriteOptions,
  type VfsProvider,
} from '@agentvfs/core';
import {
  atomicWriteRegularFile,
  ensureNoSymlinkDirChain,
  ensureRealRoot,
  InMemoryLockProvider,
  readRegularFileNoFollow,
  readRegularFilePrefixNoFollow,
  TEMP_FILE_PREFIX,
  traverseExistingNoSymlink,
  type LockProvider,
} from './fs-safe.js';

export type ScopeStrategy =
  | 'actor'
  | 'actor-scope'
  | 'root-session'
  | 'tenant'
  | ((ctx: AccessContext) => string[]);

export interface ScopedQuotas {
  maxTotalBytes: number;
  maxFiles: number;
  maxSingleFileBytes: number;
}

export interface ScopedLocalDirProviderOptions {
  id: string;
  rootDir: string;
  /** Secret salt used for HMAC-SHA256 physical directory hashing to avoid exposing raw IDs on disk. */
  salt: string;
  scopeBy: ScopeStrategy;
  readonly?: boolean;
  quotas?: Partial<ScopedQuotas>;
  lockProvider?: LockProvider;
}

export interface ScopeMetadata {
  workspaceId: string;
  scopePath: string;
  createdAt: string;
  lastAccessedAt: string;
  closedAt: string | null;
}

export interface ScopeGcOptions {
  /** Idle TTL for open scopes (default 7 days). */
  idleTtlMs?: number;
  /** Accelerated TTL for scopes marked closed (default 24 hours). */
  closedTtlMs?: number;
  nowMs?: number;
  maxRemovals?: number;
}

export interface ScopeGcReport {
  scanned: number;
  removed: number;
}

const DEFAULT_QUOTAS: ScopedQuotas = {
  maxTotalBytes: 256 * 1024 * 1024, // 256 MiB
  maxFiles: 1_000,
  maxSingleFileBytes: 50 * 1024 * 1024, // 50 MiB
};

const SAFE_SCOPE_SEGMENT = /^[A-Za-z0-9_-]{1,160}$/;
const DEFAULT_SCOPE_SEGMENT = '_default';

function hmacKey(salt: string, input: string): string {
  return createHmac('sha256', salt).update(input).digest('hex').slice(0, 32);
}

function normalizeScopeSegment(scopeId?: string | null): string {
  if (!scopeId) return DEFAULT_SCOPE_SEGMENT;
  if (scopeId === DEFAULT_SCOPE_SEGMENT) {
    throw new VfsError('VFS_INVALID_PATH', `Scope id "${DEFAULT_SCOPE_SEGMENT}" is reserved.`);
  }
  if (!SAFE_SCOPE_SEGMENT.test(scopeId)) {
    throw new VfsError('VFS_INVALID_PATH', 'Scope id contains unsupported characters.');
  }
  return scopeId;
}

/**
 * Per-actor / per-scope / per-session isolated local directory provider.
 * Each isolated scope stores its files under `<scopeDir>/files/` and metadata at `<scopeDir>/meta.json`,
 * ensuring host metadata is strictly separated from agent-accessible paths.
 */
export class ScopedLocalDirProvider implements VfsProvider {
  readonly id: string;
  readonly kind = 'posix-dir' as const;
  readonly capabilities: ProviderCapabilities;

  private readonly rootDir: string;
  private readonly salt: string;
  private readonly scopeBy: ScopeStrategy;
  private readonly isReadonly: boolean;
  private readonly quotas: ScopedQuotas;
  private readonly lockProvider: LockProvider;
  private cachedRealRoot?: string;

  constructor(options: ScopedLocalDirProviderOptions) {
    if (!options.salt || !options.salt.trim()) {
      throw new VfsError('VFS_INVALID_CONFIG', 'ScopedLocalDirProvider requires a non-empty salt.');
    }
    this.id = options.id;
    this.rootDir = path.resolve(options.rootDir);
    this.salt = options.salt;
    this.scopeBy = options.scopeBy;
    this.isReadonly = options.readonly ?? false;
    this.quotas = {
      maxTotalBytes: options.quotas?.maxTotalBytes ?? DEFAULT_QUOTAS.maxTotalBytes,
      maxFiles: options.quotas?.maxFiles ?? DEFAULT_QUOTAS.maxFiles,
      maxSingleFileBytes: options.quotas?.maxSingleFileBytes ?? DEFAULT_QUOTAS.maxSingleFileBytes,
    };
    this.lockProvider = options.lockProvider ?? new InMemoryLockProvider();
    this.capabilities = {
      read: true,
      write: !this.isReadonly,
      delete: !this.isReadonly,
      list: true,
      metadataOnly: true,
      byteRange: true,
      cas: true,
      binary: true,
      directories: true,
    };
  }

  private async realRoot(): Promise<string> {
    if (!this.cachedRealRoot) {
      this.cachedRealRoot = await ensureRealRoot(this.rootDir, true);
    }
    return this.cachedRealRoot;
  }

  private deriveScopeSegments(ctx: AccessContext, options?: ProviderReadOptions): string[] {
    const workspaceId = assertSafeIdentifier(ctx.workspaceId, 'workspaceId');
    const ownerId = assertSafeIdentifier(options?.ownerOverride ?? ctx.principal.id, 'principal.id');
    const effectiveScopeId =
      options?.scopeOverride !== undefined ? options.scopeOverride : (ctx.scopeId ?? null);

    if (typeof this.scopeBy === 'function') {
      const effectiveCtx: AccessContext = {
        ...ctx,
        principal: { ...ctx.principal, id: ownerId },
        scopeId: effectiveScopeId,
      };
      const segments = this.scopeBy(effectiveCtx);
      if (!segments.length) {
        throw new VfsError('VFS_INVALID_CONFIG', 'Custom scopeBy must return at least one segment.');
      }
      return segments.map((seg, idx) => assertSafeIdentifier(seg, `scopeSegment[${idx}]`));
    }

    switch (this.scopeBy) {
      case 'actor':
        return [hmacKey(this.salt, `${workspaceId}:${ownerId}`)];
      case 'actor-scope':
        return [
          hmacKey(this.salt, `${workspaceId}:${ownerId}`),
          normalizeScopeSegment(effectiveScopeId),
        ];
      case 'root-session': {
        const rootSessionId = assertSafeIdentifier(
          ctx.rootSessionId ?? ctx.sessionId ?? '',
          'rootSessionId',
        );
        return [
          hmacKey(this.salt, workspaceId),
          hmacKey(this.salt, `${workspaceId}:${rootSessionId}`),
        ];
      }
      case 'tenant': {
        const tenantId = assertSafeIdentifier(ctx.tenantId ?? workspaceId, 'tenantId');
        return [hmacKey(this.salt, `${tenantId}:${workspaceId}`)];
      }
    }
  }

  private scopeLockKey(segments: readonly string[]): string {
    return `${this.id}:${segments.join('/')}`;
  }

  private async locateExistingFilesRoot(segments: readonly string[]): Promise<string | null> {
    const root = await this.realRoot();
    const located = await traverseExistingNoSymlink(root, [...segments, 'files'].join('/'));
    if (!located || !located.stat.isDirectory()) return null;
    return located.physicalPath;
  }

  private async ensureScopeFilesRoot(
    ctx: AccessContext,
    segments: readonly string[],
  ): Promise<{ scopeRealDir: string; filesRealDir: string }> {
    const root = await this.realRoot();
    const scopeRealDir = await ensureNoSymlinkDirChain(root, segments, 0o750);
    const filesRealDir = await ensureNoSymlinkDirChain(scopeRealDir, ['files'], 0o750);
    await this.touchMetadata(scopeRealDir, ctx.workspaceId, segments.join('/'));
    return { scopeRealDir, filesRealDir };
  }

  private async touchMetadata(
    scopeRealDir: string,
    workspaceId: string,
    scopePath: string,
    options: { closedAt?: string | null } = {},
  ): Promise<void> {
    const metaPath = path.join(scopeRealDir, 'meta.json');
    let current: Partial<ScopeMetadata> = {};
    try {
      const raw = await fs.readFile(metaPath, 'utf8');
      current = JSON.parse(raw) as Partial<ScopeMetadata>;
    } catch {
      // Fresh scope or unreadable metadata: rewrite cleanly.
    }
    const now = new Date().toISOString();
    const next: ScopeMetadata = {
      workspaceId,
      scopePath,
      createdAt: typeof current.createdAt === 'string' ? current.createdAt : now,
      lastAccessedAt: now,
      closedAt: options.closedAt !== undefined ? options.closedAt : (current.closedAt ?? null),
    };
    await atomicWriteRegularFile(
      scopeRealDir,
      'meta.json',
      new TextEncoder().encode(JSON.stringify(next, null, 2)),
      'meta.json',
      0o600,
    );
  }

  private async computeUsage(
    filesRealDir: string,
  ): Promise<{ totalBytes: number; fileCount: number; files: Map<string, number> }> {
    const files = new Map<string, number>();
    let totalBytes = 0;

    const walk = async (dirPath: string, prefix: string): Promise<void> => {
      const dirents = await fs.readdir(dirPath, { withFileTypes: true });
      for (const entry of dirents) {
        if (entry.name.startsWith(TEMP_FILE_PREFIX)) continue;
        const fullPath = path.join(dirPath, entry.name);
        const st = await fs.lstat(fullPath);
        if (st.isSymbolicLink()) {
          throw new VfsError(
            'VFS_SYMLINK_FORBIDDEN',
            `Symbolic link detected inside isolated scope at "${prefix ? `${prefix}/${entry.name}` : entry.name}".`,
          );
        }
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (st.isDirectory()) {
          await walk(fullPath, rel);
        } else if (st.isFile()) {
          files.set(rel, st.size);
          totalBytes += st.size;
        }
      }
    };

    await walk(filesRealDir, '');
    return { totalBytes, fileCount: files.size, files };
  }

  private assertQuota(
    usage: { totalBytes: number; fileCount: number; files: Map<string, number> },
    relPath: string,
    nextBytes: number,
  ): void {
    if (nextBytes > this.quotas.maxSingleFileBytes) {
      throw new VfsError(
        'VFS_FILE_TOO_LARGE',
        `File "${relPath}" exceeds single-file quota (${nextBytes} > ${this.quotas.maxSingleFileBytes} bytes).`,
      );
    }
    const prevBytes = usage.files.get(relPath);
    const nextCount = prevBytes === undefined ? usage.fileCount + 1 : usage.fileCount;
    if (nextCount > this.quotas.maxFiles) {
      throw new VfsError(
        'VFS_QUOTA_EXCEEDED',
        `Scope file count limit exceeded (${nextCount} > ${this.quotas.maxFiles}).`,
      );
    }
    const nextTotal = usage.totalBytes - (prevBytes ?? 0) + nextBytes;
    if (nextTotal > this.quotas.maxTotalBytes) {
      throw new VfsError(
        'VFS_QUOTA_EXCEEDED',
        `Scope storage quota exceeded (${nextTotal} > ${this.quotas.maxTotalBytes} bytes).`,
      );
    }
  }

  private entryAttribution(
    ctx: AccessContext,
    options?: ProviderReadOptions,
  ): { ownerId?: string; scopeId?: string | null } {
    if (this.scopeBy === 'actor' || this.scopeBy === 'actor-scope') {
      return {
        ownerId: options?.ownerOverride ?? ctx.principal.id,
        scopeId: options?.scopeOverride !== undefined ? options.scopeOverride : (ctx.scopeId ?? null),
      };
    }
    return {};
  }

  async stat(
    relPath: string,
    ctx: AccessContext,
    options?: ProviderReadOptions,
  ): Promise<ProviderEntry | null> {
    const normalized = normalizeLogicalPath(relPath, { allowRoot: true });
    const segments = this.deriveScopeSegments(ctx, options);
    const filesRealDir = await this.locateExistingFilesRoot(segments);
    if (!filesRealDir) {
      return normalized === '' ? { relPath: '', kind: 'directory', readonly: this.isReadonly } : null;
    }

    const located = await traverseExistingNoSymlink(filesRealDir, normalized);
    if (!located) return null;
    const attribution = this.entryAttribution(ctx, options);

    if (located.stat.isDirectory()) {
      return {
        relPath: normalized,
        kind: 'directory',
        modifiedAt: new Date(located.stat.mtimeMs).toISOString(),
        readonly: this.isReadonly,
        ...attribution,
      };
    }
    if (!located.stat.isFile()) return null;

    const { bytes } = await readRegularFileNoFollow(
      located.physicalPath,
      normalized,
      this.quotas.maxSingleFileBytes,
    );
    return {
      relPath: normalized,
      kind: 'file',
      size: bytes.byteLength,
      etag: etagFromBytes(bytes),
      mimeType: sniffMimeType(normalized, bytes),
      modifiedAt: new Date(located.stat.mtimeMs).toISOString(),
      readonly: this.isReadonly,
      ...attribution,
    };
  }

  async list(relDir: string, ctx: AccessContext): Promise<ProviderEntry[]> {
    const normalized = normalizeLogicalPath(relDir, { allowRoot: true });
    const segments = this.deriveScopeSegments(ctx);
    const filesRealDir = await this.locateExistingFilesRoot(segments);
    if (!filesRealDir) return [];

    const located = await traverseExistingNoSymlink(filesRealDir, normalized);
    if (!located) return [];
    if (!located.stat.isDirectory()) {
      throw new VfsError('VFS_NOT_A_DIRECTORY', `Path "${normalized}" is not a directory.`);
    }

    const names = (await fs.readdir(located.physicalPath))
      .filter((name) => !name.startsWith(TEMP_FILE_PREFIX))
      .sort((a, b) => a.localeCompare(b));
    const attribution = this.entryAttribution(ctx);

    const results: ProviderEntry[] = [];
    for (const name of names) {
      const childRel = normalized ? `${normalized}/${name}` : name;
      const childFull = path.join(located.physicalPath, name);
      const st = await fs.lstat(childFull).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        results.push({
          relPath: childRel,
          kind: 'directory',
          modifiedAt: new Date(st.mtimeMs).toISOString(),
          readonly: this.isReadonly,
          ...attribution,
        });
      } else if (st.isFile()) {
        const { bytes } = await readRegularFileNoFollow(
          childFull,
          childRel,
          this.quotas.maxSingleFileBytes,
        );
        results.push({
          relPath: childRel,
          kind: 'file',
          size: bytes.byteLength,
          etag: etagFromBytes(bytes),
          mimeType: sniffMimeType(childRel, bytes),
          modifiedAt: new Date(st.mtimeMs).toISOString(),
          readonly: this.isReadonly,
          ...attribution,
        });
      }
    }
    return results;
  }

  async read(
    relPath: string,
    ctx: AccessContext,
    options?: ProviderReadOptions,
  ): Promise<{ bytes: Uint8Array; entry: ProviderEntry }> {
    const normalized = normalizeLogicalPath(relPath);
    const segments = this.deriveScopeSegments(ctx, options);
    const filesRealDir = await this.locateExistingFilesRoot(segments);
    if (!filesRealDir) {
      throw new VfsError('VFS_NOT_FOUND', `File not found: "${normalized}".`);
    }
    const located = await traverseExistingNoSymlink(filesRealDir, normalized);
    if (!located) {
      throw new VfsError('VFS_NOT_FOUND', `File not found: "${normalized}".`);
    }
    if (located.stat.isDirectory()) {
      throw new VfsError('VFS_IS_DIRECTORY', `Path "${normalized}" is a directory.`);
    }

    const maxBytes =
      options?.maxBytes !== undefined
        ? Math.min(options.maxBytes, this.quotas.maxSingleFileBytes)
        : this.quotas.maxSingleFileBytes;
    const { bytes, mtimeMs } = await readRegularFileNoFollow(
      located.physicalPath,
      normalized,
      maxBytes,
    );
    const scopeDir = path.dirname(filesRealDir);
    await this.touchMetadata(scopeDir, ctx.workspaceId, segments.join('/')).catch(() => undefined);

    return {
      bytes,
      entry: {
        relPath: normalized,
        kind: 'file',
        size: bytes.byteLength,
        etag: etagFromBytes(bytes),
        mimeType: sniffMimeType(normalized, bytes),
        modifiedAt: new Date(mtimeMs).toISOString(),
        readonly: this.isReadonly,
        ...this.entryAttribution(ctx, options),
      },
    };
  }

  async readPrefix(
    relPath: string,
    ctx: AccessContext,
    maxBytes: number,
    options?: ProviderReadOptions,
  ): Promise<Uint8Array> {
    const normalized = normalizeLogicalPath(relPath);
    const segments = this.deriveScopeSegments(ctx, options);
    const filesRealDir = await this.locateExistingFilesRoot(segments);
    if (!filesRealDir) {
      throw new VfsError('VFS_NOT_FOUND', `File not found: "${normalized}".`);
    }
    const located = await traverseExistingNoSymlink(filesRealDir, normalized);
    if (!located) {
      throw new VfsError('VFS_NOT_FOUND', `File not found: "${normalized}".`);
    }
    return readRegularFilePrefixNoFollow(located.physicalPath, normalized, maxBytes);
  }

  async write(
    relPath: string,
    bytes: Uint8Array,
    ctx: AccessContext,
    options?: ProviderWriteOptions,
  ): Promise<ProviderEntry> {
    if (this.isReadonly) {
      throw new VfsError('VFS_READONLY', `Provider "${this.id}" is read-only.`);
    }
    const normalized = normalizeLogicalPath(relPath);
    const segments = this.deriveScopeSegments(ctx);

    return this.lockProvider.withLock(this.scopeLockKey(segments), async () => {
      const { scopeRealDir, filesRealDir } = await this.ensureScopeFilesRoot(ctx, segments);
      const existing = await traverseExistingNoSymlink(filesRealDir, normalized);
      if (existing?.stat.isDirectory()) {
        throw new VfsError(
          'VFS_IS_DIRECTORY',
          `Cannot overwrite directory "${normalized}" with a file.`,
        );
      }

      let currentEtag: string | null = null;
      if (existing) {
        const current = await readRegularFileNoFollow(
          existing.physicalPath,
          normalized,
          this.quotas.maxSingleFileBytes,
        );
        currentEtag = etagFromBytes(current.bytes);
      }

      if (options?.expectedEtag === null) {
        if (currentEtag !== null) {
          throw new VfsError(
            'VFS_ALREADY_EXISTS',
            `File "${normalized}" already exists (etag=${currentEtag}).`,
            { details: { currentEtag } },
          );
        }
      } else if (typeof options?.expectedEtag === 'string') {
        if (currentEtag === null || currentEtag !== options.expectedEtag) {
          throw new VfsError(
            'VFS_ETAG_CONFLICT',
            `ETag mismatch for "${normalized}" (expected=${options.expectedEtag}, current=${currentEtag ?? 'null'}).`,
            { details: { expectedEtag: options.expectedEtag, currentEtag } },
          );
        }
      }

      const usage = await this.computeUsage(filesRealDir);
      this.assertQuota(usage, normalized, bytes.byteLength);

      const parts = normalized.split('/');
      const fileName = parts.pop()!;
      const parentReal = await ensureNoSymlinkDirChain(filesRealDir, parts, 0o750);
      const { mtimeMs } = await atomicWriteRegularFile(parentReal, fileName, bytes, normalized);
      await this.touchMetadata(scopeRealDir, ctx.workspaceId, segments.join('/'));

      return {
        relPath: normalized,
        kind: 'file',
        size: bytes.byteLength,
        etag: etagFromBytes(bytes),
        mimeType: options?.mimeType ?? sniffMimeType(normalized, bytes),
        modifiedAt: new Date(mtimeMs).toISOString(),
        readonly: false,
        ...this.entryAttribution(ctx),
      };
    });
  }

  async delete(
    relPath: string,
    ctx: AccessContext,
    options?: ProviderDeleteOptions,
  ): Promise<boolean> {
    if (this.isReadonly) {
      throw new VfsError('VFS_READONLY', `Provider "${this.id}" is read-only.`);
    }
    const normalized = normalizeLogicalPath(relPath);
    const segments = this.deriveScopeSegments(ctx);

    return this.lockProvider.withLock(this.scopeLockKey(segments), async () => {
      const filesRealDir = await this.locateExistingFilesRoot(segments);
      if (!filesRealDir) return false;
      const existing = await traverseExistingNoSymlink(filesRealDir, normalized);
      if (!existing) return false;
      if (existing.stat.isDirectory()) {
        throw new VfsError('VFS_IS_DIRECTORY', `Cannot delete directory "${normalized}".`);
      }

      if (options?.expectedEtag !== undefined) {
        const current = await readRegularFileNoFollow(
          existing.physicalPath,
          normalized,
          this.quotas.maxSingleFileBytes,
        );
        const currentEtag = etagFromBytes(current.bytes);
        if (currentEtag !== options.expectedEtag) {
          throw new VfsError(
            'VFS_ETAG_CONFLICT',
            `ETag mismatch deleting "${normalized}" (expected=${options.expectedEtag}, current=${currentEtag}).`,
          );
        }
      }

      await fs.unlink(existing.physicalPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      await this.touchMetadata(path.dirname(filesRealDir), ctx.workspaceId, segments.join('/'));
      return true;
    });
  }

  /**
   * Clone all files from one scope into another (e.g., for conversation/thread branching).
   */
  async cloneScope(sourceCtx: AccessContext, targetCtx: AccessContext): Promise<{ copiedFiles: number }> {
    const sourceSegments = this.deriveScopeSegments(sourceCtx);
    const targetSegments = this.deriveScopeSegments(targetCtx);
    if (sourceSegments.join('/') === targetSegments.join('/')) {
      return { copiedFiles: 0 };
    }

    const sourceFilesDir = await this.locateExistingFilesRoot(sourceSegments);
    if (!sourceFilesDir) return { copiedFiles: 0 };

    return this.lockProvider.withLock(this.scopeLockKey(targetSegments), async () => {
      const { filesRealDir } = await this.ensureScopeFilesRoot(targetCtx, targetSegments);
      let copiedFiles = 0;

      const copyTree = async (srcDir: string, relSegments: string[]): Promise<void> => {
        const dirents = await fs.readdir(srcDir, { withFileTypes: true });
        for (const entry of dirents) {
          if (entry.name.startsWith(TEMP_FILE_PREFIX)) continue;
          const full = path.join(srcDir, entry.name);
          const st = await fs.lstat(full);
          if (st.isSymbolicLink()) continue;
          const nextSegments = [...relSegments, entry.name];
          if (st.isDirectory()) {
            await ensureNoSymlinkDirChain(filesRealDir, nextSegments, 0o750);
            await copyTree(full, nextSegments);
          } else if (st.isFile() && st.size <= this.quotas.maxSingleFileBytes) {
            const { bytes } = await readRegularFileNoFollow(
              full,
              nextSegments.join('/'),
              this.quotas.maxSingleFileBytes,
            );
            const parentReal = await ensureNoSymlinkDirChain(filesRealDir, relSegments, 0o750);
            await atomicWriteRegularFile(
              parentReal,
              entry.name,
              bytes,
              nextSegments.join('/'),
            );
            copiedFiles += 1;
          }
        }
      };

      await copyTree(sourceFilesDir, []);
      return { copiedFiles };
    });
  }

  /** Mark a scope closed so `gcExpiredScopes()` reclaims it on the accelerated closed TTL. */
  async markScopeClosed(ctx: AccessContext, closedAtIso = new Date().toISOString()): Promise<boolean> {
    const segments = this.deriveScopeSegments(ctx);
    const root = await this.realRoot();
    const located = await traverseExistingNoSymlink(root, segments.join('/'));
    if (!located || !located.stat.isDirectory()) return false;
    await this.touchMetadata(located.physicalPath, ctx.workspaceId, segments.join('/'), {
      closedAt: closedAtIso,
    });
    return true;
  }

  /** Reclaim expired scopes based on `meta.json` idle and closed TTLs. */
  async gcExpiredScopes(options: ScopeGcOptions = {}): Promise<ScopeGcReport> {
    const idleTtlMs = options.idleTtlMs ?? 7 * 24 * 3600_000;
    const closedTtlMs = options.closedTtlMs ?? 24 * 3600_000;
    const nowMs = options.nowMs ?? Date.now();
    const maxRemovals = options.maxRemovals ?? 100;

    const root = await this.realRoot();
    let scanned = 0;
    let removed = 0;

    const scanDir = async (dirPath: string): Promise<void> => {
      if (removed >= maxRemovals) return;
      const dirents = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
      const hasMeta = dirents.some((d) => d.isFile() && d.name === 'meta.json');
      if (hasMeta) {
        scanned += 1;
        const metaPath = path.join(dirPath, 'meta.json');
        let expired = false;
        try {
          const parsed = JSON.parse(await fs.readFile(metaPath, 'utf8')) as Partial<ScopeMetadata>;
          const lastMs = Date.parse(parsed.lastAccessedAt ?? parsed.createdAt ?? '');
          const closedMs = parsed.closedAt ? Date.parse(parsed.closedAt) : Number.NaN;
          if (Number.isFinite(closedMs) && nowMs - closedMs >= closedTtlMs) {
            expired = true;
          } else if (Number.isFinite(lastMs) && nowMs - lastMs >= idleTtlMs) {
            expired = true;
          }
        } catch {
          const st = await fs.lstat(dirPath).catch(() => null);
          if (st && nowMs - st.mtimeMs >= idleTtlMs) expired = true;
        }
        if (expired) {
          await fs.rm(dirPath, { recursive: true, force: true });
          removed += 1;
        }
        return;
      }

      for (const entry of dirents) {
        if (removed >= maxRemovals) return;
        if (!entry.isDirectory()) continue;
        const child = path.join(dirPath, entry.name);
        const st = await fs.lstat(child).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
        await scanDir(child);
      }
    };

    await scanDir(root);
    return { scanned, removed };
  }
}
