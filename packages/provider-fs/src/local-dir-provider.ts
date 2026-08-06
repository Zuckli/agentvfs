import fs from 'node:fs/promises';
import path from 'node:path';
import {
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

export interface LocalDirProviderOptions {
  id: string;
  rootDir: string;
  readonly?: boolean;
  /** Create rootDir automatically if missing. Defaults to !readonly. */
  createRootIfMissing?: boolean;
  maxSingleFileBytes?: number;
  /** Directory/file names skipped during list(). Defaults to ['.git']. */
  ignoreNames?: readonly string[];
  lockProvider?: LockProvider;
}

const DEFAULT_MAX_SINGLE_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB

export class LocalDirProvider implements VfsProvider {
  readonly id: string;
  readonly kind = 'posix-dir' as const;
  readonly capabilities: ProviderCapabilities;

  private readonly rootDir: string;
  private readonly isReadonly: boolean;
  private readonly createRootIfMissing: boolean;
  private readonly maxSingleFileBytes: number;
  private readonly ignoreNames: ReadonlySet<string>;
  private readonly lockProvider: LockProvider;
  private cachedRealRoot?: string;

  constructor(options: LocalDirProviderOptions) {
    this.id = options.id;
    this.rootDir = path.resolve(options.rootDir);
    this.isReadonly = options.readonly ?? false;
    this.createRootIfMissing = options.createRootIfMissing ?? !this.isReadonly;
    this.maxSingleFileBytes = options.maxSingleFileBytes ?? DEFAULT_MAX_SINGLE_FILE_BYTES;
    this.ignoreNames = new Set(options.ignoreNames ?? ['.git']);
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
      this.cachedRealRoot = await ensureRealRoot(this.rootDir, this.createRootIfMissing);
    }
    return this.cachedRealRoot;
  }

  private async computeFileEntry(
    relPath: string,
    physicalPath: string,
    mtimeMs: number,
  ): Promise<ProviderEntry> {
    const { bytes } = await readRegularFileNoFollow(physicalPath, relPath, this.maxSingleFileBytes);
    return {
      relPath,
      kind: 'file',
      size: bytes.byteLength,
      etag: etagFromBytes(bytes),
      mimeType: sniffMimeType(relPath, bytes),
      modifiedAt: new Date(mtimeMs).toISOString(),
      readonly: this.isReadonly,
    };
  }

  async stat(
    relPath: string,
    _ctx: AccessContext,
    _options?: ProviderReadOptions,
  ): Promise<ProviderEntry | null> {
    const normalized = normalizeLogicalPath(relPath, { allowRoot: true });
    const root = await this.realRoot();
    const located = await traverseExistingNoSymlink(root, normalized);
    if (!located) return null;
    if (located.stat.isDirectory()) {
      return {
        relPath: normalized,
        kind: 'directory',
        modifiedAt: new Date(located.stat.mtimeMs).toISOString(),
        readonly: this.isReadonly,
      };
    }
    if (!located.stat.isFile()) return null;
    if (located.stat.size > this.maxSingleFileBytes) {
      return {
        relPath: normalized,
        kind: 'file',
        size: located.stat.size,
        mimeType: sniffMimeType(normalized),
        modifiedAt: new Date(located.stat.mtimeMs).toISOString(),
        readonly: this.isReadonly,
      };
    }
    return this.computeFileEntry(normalized, located.physicalPath, located.stat.mtimeMs);
  }

  async list(relDir: string, _ctx: AccessContext): Promise<ProviderEntry[]> {
    const normalized = normalizeLogicalPath(relDir, { allowRoot: true });
    const root = await this.realRoot();
    const located = await traverseExistingNoSymlink(root, normalized);
    if (!located) return [];
    if (!located.stat.isDirectory()) {
      throw new VfsError('VFS_NOT_A_DIRECTORY', `Path "${normalized}" is not a directory.`);
    }

    const names = (await fs.readdir(located.physicalPath))
      .filter((name) => !name.startsWith(TEMP_FILE_PREFIX) && !this.ignoreNames.has(name))
      .sort((a, b) => a.localeCompare(b));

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
        });
      } else if (st.isFile()) {
        if (st.size <= this.maxSingleFileBytes) {
          results.push(await this.computeFileEntry(childRel, childFull, st.mtimeMs));
        } else {
          results.push({
            relPath: childRel,
            kind: 'file',
            size: st.size,
            mimeType: sniffMimeType(childRel),
            modifiedAt: new Date(st.mtimeMs).toISOString(),
            readonly: this.isReadonly,
          });
        }
      }
    }
    return results;
  }

  async read(
    relPath: string,
    _ctx: AccessContext,
    options?: ProviderReadOptions,
  ): Promise<{ bytes: Uint8Array; entry: ProviderEntry }> {
    const normalized = normalizeLogicalPath(relPath);
    const root = await this.realRoot();
    const located = await traverseExistingNoSymlink(root, normalized);
    if (!located) {
      throw new VfsError('VFS_NOT_FOUND', `File not found: "${normalized}".`);
    }
    if (located.stat.isDirectory()) {
      throw new VfsError('VFS_IS_DIRECTORY', `Path "${normalized}" is a directory.`);
    }
    const maxBytes =
      options?.maxBytes !== undefined
        ? Math.min(options.maxBytes, this.maxSingleFileBytes)
        : this.maxSingleFileBytes;
    const { bytes, mtimeMs } = await readRegularFileNoFollow(
      located.physicalPath,
      normalized,
      maxBytes,
    );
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
      },
    };
  }

  async readPrefix(
    relPath: string,
    _ctx: AccessContext,
    maxBytes: number,
    _options?: ProviderReadOptions,
  ): Promise<Uint8Array> {
    const normalized = normalizeLogicalPath(relPath);
    const root = await this.realRoot();
    const located = await traverseExistingNoSymlink(root, normalized);
    if (!located) {
      throw new VfsError('VFS_NOT_FOUND', `File not found: "${normalized}".`);
    }
    return readRegularFilePrefixNoFollow(located.physicalPath, normalized, maxBytes);
  }

  async write(
    relPath: string,
    bytes: Uint8Array,
    _ctx: AccessContext,
    options?: ProviderWriteOptions,
  ): Promise<ProviderEntry> {
    if (this.isReadonly) {
      throw new VfsError('VFS_READONLY', `Provider "${this.id}" is read-only.`);
    }
    const normalized = normalizeLogicalPath(relPath);
    if (bytes.byteLength > this.maxSingleFileBytes) {
      throw new VfsError(
        'VFS_FILE_TOO_LARGE',
        `File "${normalized}" exceeds single-file limit (${bytes.byteLength} > ${this.maxSingleFileBytes} bytes).`,
      );
    }

    const root = await this.realRoot();
    return this.lockProvider.withLock(`${this.id}:${normalized}`, async () => {
      const existing = await traverseExistingNoSymlink(root, normalized);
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
          this.maxSingleFileBytes,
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

      const segments = normalized.split('/');
      const fileName = segments.pop()!;
      const parentReal = await ensureNoSymlinkDirChain(root, segments);
      const { mtimeMs } = await atomicWriteRegularFile(parentReal, fileName, bytes, normalized);

      return {
        relPath: normalized,
        kind: 'file',
        size: bytes.byteLength,
        etag: etagFromBytes(bytes),
        mimeType: options?.mimeType ?? sniffMimeType(normalized, bytes),
        modifiedAt: new Date(mtimeMs).toISOString(),
        readonly: false,
      };
    });
  }

  async delete(
    relPath: string,
    _ctx: AccessContext,
    options?: ProviderDeleteOptions,
  ): Promise<boolean> {
    if (this.isReadonly) {
      throw new VfsError('VFS_READONLY', `Provider "${this.id}" is read-only.`);
    }
    const normalized = normalizeLogicalPath(relPath);
    const root = await this.realRoot();

    return this.lockProvider.withLock(`${this.id}:${normalized}`, async () => {
      const existing = await traverseExistingNoSymlink(root, normalized);
      if (!existing) return false;
      if (existing.stat.isDirectory()) {
        throw new VfsError('VFS_IS_DIRECTORY', `Cannot delete directory "${normalized}".`);
      }
      if (options?.expectedEtag !== undefined) {
        const current = await readRegularFileNoFollow(
          existing.physicalPath,
          normalized,
          this.maxSingleFileBytes,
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
      return true;
    });
  }
}
