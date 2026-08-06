import { VfsError } from './errors.js';
import { etagFromBytes, sniffMimeType } from './mime.js';
import { dirnameLogical, normalizeLogicalPath } from './path.js';
import type {
  AccessContext,
  ProviderCapabilities,
  ProviderDeleteOptions,
  ProviderEntry,
  ProviderReadOptions,
  ProviderWriteOptions,
  VfsProvider,
} from './types.js';

export interface MemoryProviderOptions {
  id: string;
  readonly?: boolean;
  /** Optional key function to isolate entries per AccessContext (defaults to shared single namespace). */
  namespaceKey?: (ctx: AccessContext) => string;
  initialFiles?: Record<string, string | Uint8Array>;
  quotas?: {
    maxTotalBytes?: number;
    maxFiles?: number;
    maxSingleFileBytes?: number;
  };
}

interface StoredFile {
  bytes: Uint8Array;
  etag: string;
  mimeType: string;
  modifiedAt: string;
  ownerId?: string;
  scopeId?: string | null;
}

export class MemoryProvider implements VfsProvider {
  readonly id: string;
  readonly kind = 'memory' as const;
  readonly capabilities: ProviderCapabilities;

  private readonly isReadonly: boolean;
  private readonly namespaceKeyFn: (ctx: AccessContext) => string;
  private readonly namespaces = new Map<string, Map<string, StoredFile>>();
  private readonly quotas: {
    maxTotalBytes: number;
    maxFiles: number;
    maxSingleFileBytes: number;
  };

  constructor(options: MemoryProviderOptions) {
    this.id = options.id;
    this.isReadonly = options.readonly ?? false;
    this.namespaceKeyFn = options.namespaceKey ?? (() => '__default__');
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
    this.quotas = {
      maxTotalBytes: options.quotas?.maxTotalBytes ?? 256 * 1024 * 1024,
      maxFiles: options.quotas?.maxFiles ?? 10_000,
      maxSingleFileBytes: options.quotas?.maxSingleFileBytes ?? 50 * 1024 * 1024,
    };

    if (options.initialFiles) {
      const store = this.getStore('__default__');
      const now = new Date().toISOString();
      for (const [rawPath, content] of Object.entries(options.initialFiles)) {
        const relPath = normalizeLogicalPath(rawPath);
        const bytes =
          typeof content === 'string'
            ? new TextEncoder().encode(content)
            : new Uint8Array(content);
        store.set(relPath, {
          bytes,
          etag: etagFromBytes(bytes),
          mimeType: sniffMimeType(relPath, bytes),
          modifiedAt: now,
        });
      }
    }
  }

  private resolveNamespaceKey(ctx: AccessContext, options?: ProviderReadOptions): string {
    if (options?.scopeOverride !== undefined || options?.ownerOverride !== undefined) {
      const effectiveCtx: AccessContext = {
        ...ctx,
        ...(options.scopeOverride !== undefined ? { scopeId: options.scopeOverride } : {}),
        ...(options.ownerOverride !== undefined
          ? { principal: { ...ctx.principal, id: options.ownerOverride } }
          : {}),
      };
      return this.namespaceKeyFn(effectiveCtx);
    }
    return this.namespaceKeyFn(ctx);
  }

  private getStore(key: string): Map<string, StoredFile> {
    let store = this.namespaces.get(key);
    if (!store) {
      store = new Map<string, StoredFile>();
      this.namespaces.set(key, store);
    }
    return store;
  }

  private toEntry(relPath: string, file: StoredFile): ProviderEntry {
    return {
      relPath,
      kind: 'file',
      size: file.bytes.byteLength,
      etag: file.etag,
      mimeType: file.mimeType,
      modifiedAt: file.modifiedAt,
      readonly: this.isReadonly,
      ownerId: file.ownerId,
      scopeId: file.scopeId,
    };
  }

  async stat(
    relPath: string,
    ctx: AccessContext,
    options?: ProviderReadOptions,
  ): Promise<ProviderEntry | null> {
    const normalized = normalizeLogicalPath(relPath, { allowRoot: true });
    const store = this.getStore(this.resolveNamespaceKey(ctx, options));
    if (normalized === '') {
      return { relPath: '', kind: 'directory', readonly: this.isReadonly };
    }
    const exact = store.get(normalized);
    if (exact) return this.toEntry(normalized, exact);

    const prefix = `${normalized}/`;
    for (const key of store.keys()) {
      if (key.startsWith(prefix)) {
        return { relPath: normalized, kind: 'directory', readonly: this.isReadonly };
      }
    }
    return null;
  }

  async list(relDir: string, ctx: AccessContext): Promise<ProviderEntry[]> {
    const normalized = normalizeLogicalPath(relDir, { allowRoot: true });
    const store = this.getStore(this.resolveNamespaceKey(ctx));
    if (normalized !== '' && store.has(normalized)) {
      throw new VfsError('VFS_NOT_A_DIRECTORY', `Path "${normalized}" is a file, not a directory.`);
    }

    const prefix = normalized === '' ? '' : `${normalized}/`;
    const entries = new Map<string, ProviderEntry>();

    for (const [filePath, stored] of store.entries()) {
      if (normalized !== '' && !filePath.startsWith(prefix)) continue;
      const remainder = normalized === '' ? filePath : filePath.slice(prefix.length);
      if (!remainder) continue;
      const slashIdx = remainder.indexOf('/');
      if (slashIdx >= 0) {
        const dirName = remainder.slice(0, slashIdx);
        const childRel = normalized === '' ? dirName : `${normalized}/${dirName}`;
        if (!entries.has(childRel)) {
          entries.set(childRel, {
            relPath: childRel,
            kind: 'directory',
            readonly: this.isReadonly,
          });
        }
      } else {
        entries.set(filePath, this.toEntry(filePath, stored));
      }
    }

    return [...entries.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
  }

  async read(
    relPath: string,
    ctx: AccessContext,
    options?: ProviderReadOptions,
  ): Promise<{ bytes: Uint8Array; entry: ProviderEntry }> {
    const normalized = normalizeLogicalPath(relPath);
    const store = this.getStore(this.resolveNamespaceKey(ctx, options));
    const stored = store.get(normalized);
    if (!stored) {
      const dirStat = await this.stat(normalized, ctx, options);
      if (dirStat?.kind === 'directory') {
        throw new VfsError('VFS_IS_DIRECTORY', `Path "${normalized}" is a directory.`);
      }
      throw new VfsError('VFS_NOT_FOUND', `File not found: "${normalized}".`);
    }
    if (options?.maxBytes !== undefined && stored.bytes.byteLength > options.maxBytes) {
      throw new VfsError(
        'VFS_FILE_TOO_LARGE',
        `File "${normalized}" exceeds read limit (${stored.bytes.byteLength} > ${options.maxBytes} bytes).`,
      );
    }
    return {
      bytes: new Uint8Array(stored.bytes),
      entry: this.toEntry(normalized, stored),
    };
  }

  async readPrefix(
    relPath: string,
    ctx: AccessContext,
    maxBytes: number,
    options?: ProviderReadOptions,
  ): Promise<Uint8Array> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new VfsError('VFS_INVALID_PATH', 'maxBytes must be a positive safe integer.');
    }
    const { bytes } = await this.read(relPath, ctx, {
      scopeOverride: options?.scopeOverride,
      ownerOverride: options?.ownerOverride,
    });
    return bytes.subarray(0, Math.min(bytes.byteLength, maxBytes));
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
    const store = this.getStore(this.resolveNamespaceKey(ctx));

    // Reject overwriting a directory or placing a file under an existing file path.
    const prefix = `${normalized}/`;
    for (const existingPath of store.keys()) {
      if (existingPath.startsWith(prefix)) {
        throw new VfsError(
          'VFS_IS_DIRECTORY',
          `Cannot overwrite directory "${normalized}" with a file.`,
        );
      }
    }
    let parent = dirnameLogical(normalized);
    while (parent) {
      if (store.has(parent)) {
        throw new VfsError(
          'VFS_NOT_A_DIRECTORY',
          `Parent path "${parent}" is a file, not a directory.`,
        );
      }
      parent = dirnameLogical(parent);
    }

    const existing = store.get(normalized);
    if (options?.expectedEtag === null) {
      if (existing) {
        throw new VfsError(
          'VFS_ALREADY_EXISTS',
          `File "${normalized}" already exists (etag=${existing.etag}).`,
          { details: { currentEtag: existing.etag } },
        );
      }
    } else if (typeof options?.expectedEtag === 'string') {
      if (!existing || existing.etag !== options.expectedEtag) {
        throw new VfsError(
          'VFS_ETAG_CONFLICT',
          `ETag mismatch for "${normalized}" (expected=${options.expectedEtag}, current=${existing?.etag ?? 'null'}).`,
          { details: { expectedEtag: options.expectedEtag, currentEtag: existing?.etag ?? null } },
        );
      }
    }

    if (bytes.byteLength > this.quotas.maxSingleFileBytes) {
      throw new VfsError(
        'VFS_FILE_TOO_LARGE',
        `File "${normalized}" exceeds single-file limit (${bytes.byteLength} > ${this.quotas.maxSingleFileBytes} bytes).`,
      );
    }
    let totalBytes = 0;
    for (const [k, v] of store.entries()) {
      if (k !== normalized) totalBytes += v.bytes.byteLength;
    }
    const nextFileCount = existing ? store.size : store.size + 1;
    if (nextFileCount > this.quotas.maxFiles) {
      throw new VfsError(
        'VFS_QUOTA_EXCEEDED',
        `File count limit exceeded (${nextFileCount} > ${this.quotas.maxFiles}).`,
      );
    }
    if (totalBytes + bytes.byteLength > this.quotas.maxTotalBytes) {
      throw new VfsError(
        'VFS_QUOTA_EXCEEDED',
        `Storage quota exceeded (${totalBytes + bytes.byteLength} > ${this.quotas.maxTotalBytes} bytes).`,
      );
    }

    const copy = new Uint8Array(bytes);
    const stored: StoredFile = {
      bytes: copy,
      etag: etagFromBytes(copy),
      mimeType: options?.mimeType ?? sniffMimeType(normalized, copy),
      modifiedAt: new Date().toISOString(),
      ownerId: ctx.principal.id,
      scopeId: ctx.scopeId ?? null,
    };
    store.set(normalized, stored);
    return this.toEntry(normalized, stored);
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
    const store = this.getStore(this.resolveNamespaceKey(ctx));
    const existing = store.get(normalized);
    if (!existing) return false;
    if (options?.expectedEtag !== undefined && existing.etag !== options.expectedEtag) {
      throw new VfsError(
        'VFS_ETAG_CONFLICT',
        `ETag mismatch deleting "${normalized}" (expected=${options.expectedEtag}, current=${existing.etag}).`,
      );
    }
    store.delete(normalized);
    return true;
  }
}
