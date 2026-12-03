import { VfsError } from './errors.js';
import { isRasterImageMime, looksLikeUtf8Text, sniffMimeType } from './mime.js';
import {
  basenameLogical,
  globToRegExp,
  isWithinPrefix,
  joinLogicalPath,
  normalizeLogicalPath,
  normalizeMountPrefix,
  stripPrefix,
} from './path.js';
import { DefaultAccessPolicy } from './policy.js';
import { decodeStableId, encodeStableId } from './stable-id.js';
import type {
  AccessContext,
  AccessOperation,
  AccessPolicy,
  DirectMountConfig,
  MountConfig,
  MountSummary,
  OverlayLayerConfig,
  OverlayMountConfig,
  OverlayWritePolicy,
  PromoteInput,
  PromoteReceipt,
  ProviderEntry,
  ProviderReadOptions,
  VfsEditOperation,
  VfsGlobOptions,
  VfsGlobResult,
  VfsGrepMatch,
  VfsGrepOptions,
  VfsGrepResult,
  VfsListOptions,
  VfsListResult,
  VfsNodeMeta,
  VfsProvider,
  VfsReadResult,
  VfsTextReadResult,
  VirtualFileSystemOptions,
} from './types.js';

const DEFAULT_MAX_READ_TEXT_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
const DEFAULT_GREP_MAX_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB
const DEFAULT_GREP_MAX_SCAN_BYTES = 32 * 1024 * 1024; // 32 MiB
const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1000;

interface NormalizedDirectMount {
  kind: 'direct';
  id: string;
  prefix: string;
  provider: VfsProvider;
  readonly: boolean;
  hidden: boolean;
  promoteTarget: boolean;
  policy?: AccessPolicy;
  scopeTag?: string;
}

interface NormalizedOverlayLayer {
  id: string;
  provider: VfsProvider;
  readonly: boolean;
  promoteTarget: boolean;
  scopeTag?: string;
}

interface NormalizedOverlayMount {
  kind: 'overlay';
  id: string;
  prefix: string;
  layers: readonly NormalizedOverlayLayer[];
  writePolicy: OverlayWritePolicy;
  hidden: boolean;
  policy?: AccessPolicy;
}

type NormalizedMount = NormalizedDirectMount | NormalizedOverlayMount;

interface ResolvedTarget {
  mount: NormalizedMount;
  layer?: NormalizedOverlayLayer;
  provider: VfsProvider;
  logicalPath: string;
  relPath: string;
  entry: ProviderEntry;
  readonly: boolean;
  readOptions?: ProviderReadOptions;
}

export interface VfsReadTextOptions {
  offset?: number;
  limit?: number;
  metadataOnly?: boolean;
  ifVersion?: string;
  maxTextBytes?: number;
  maxImageBytes?: number;
}

export class VirtualFileSystem {
  private readonly mounts: readonly NormalizedMount[];
  private readonly mountById: ReadonlyMap<string, NormalizedMount>;
  private readonly globalPolicy: AccessPolicy;
  private readonly pathStripPrefixes?: readonly string[];

  constructor(options: VirtualFileSystemOptions) {
    if (!options.mounts.length) {
      throw new VfsError('VFS_INVALID_CONFIG', 'VirtualFileSystem requires at least one mount.');
    }
    this.globalPolicy = options.policy ?? new DefaultAccessPolicy();
    this.pathStripPrefixes = options.pathStripPrefixes;

    const seenIds = new Set<string>();
    const seenPrefixes = new Set<string>();
    const normalized: NormalizedMount[] = [];

    for (const rawMount of options.mounts) {
      if (!rawMount.id || !rawMount.id.trim()) {
        throw new VfsError('VFS_INVALID_CONFIG', 'Every mount must have a non-empty id.');
      }
      if (seenIds.has(rawMount.id)) {
        throw new VfsError('VFS_INVALID_CONFIG', `Duplicate mount id "${rawMount.id}".`);
      }
      seenIds.add(rawMount.id);

      const prefix = normalizeMountPrefix(rawMount.prefix);
      if (seenPrefixes.has(prefix)) {
        throw new VfsError(
          'VFS_INVALID_CONFIG',
          `Duplicate mount prefix "${prefix || '/'}". Use an overlay mount to layer multiple providers at the same prefix.`,
        );
      }
      seenPrefixes.add(prefix);

      if (rawMount.kind === 'overlay') {
        normalized.push(this.normalizeOverlayMount(rawMount, prefix));
      } else {
        normalized.push(this.normalizeDirectMount(rawMount, prefix));
      }
    }

    // Sort longest prefix first for deterministic longest-prefix routing.
    normalized.sort((a, b) => b.prefix.length - a.prefix.length || a.prefix.localeCompare(b.prefix));
    this.mounts = normalized;
    this.mountById = new Map(normalized.map((m) => [m.id, m]));
  }

  private normalizeDirectMount(raw: DirectMountConfig, prefix: string): NormalizedDirectMount {
    const readonly = raw.readonly ?? !raw.provider.capabilities.write;
    const hidden = raw.hidden ?? false;
    return {
      kind: 'direct',
      id: raw.id,
      prefix,
      provider: raw.provider,
      readonly,
      hidden,
      promoteTarget: raw.promoteTarget ?? (!readonly && !hidden && raw.provider.capabilities.write),
      policy: raw.policy,
      scopeTag: raw.scopeTag,
    };
  }

  private normalizeOverlayMount(raw: OverlayMountConfig, prefix: string): NormalizedOverlayMount {
    if (!raw.layers.length) {
      throw new VfsError(
        'VFS_INVALID_CONFIG',
        `Overlay mount "${raw.id}" must declare at least one layer.`,
      );
    }
    const layerIds = new Set<string>();
    const layers: NormalizedOverlayLayer[] = raw.layers.map((layer: OverlayLayerConfig) => {
      if (!layer.id || layerIds.has(layer.id)) {
        throw new VfsError(
          'VFS_INVALID_CONFIG',
          `Duplicate or empty layer id "${layer.id}" in overlay mount "${raw.id}".`,
        );
      }
      layerIds.add(layer.id);
      const readonly = layer.readonly ?? !layer.provider.capabilities.write;
      return {
        id: layer.id,
        provider: layer.provider,
        readonly,
        promoteTarget: layer.promoteTarget ?? (!readonly && layer.provider.capabilities.write),
        scopeTag: layer.scopeTag,
      };
    });

    return {
      kind: 'overlay',
      id: raw.id,
      prefix,
      layers,
      writePolicy: raw.writePolicy ?? 'edit-in-place-or-upper',
      hidden: raw.hidden ?? false,
      policy: raw.policy,
    };
  }

  listMounts(): MountSummary[] {
    return this.mounts.map((mount) =>
      mount.kind === 'overlay'
        ? {
            id: mount.id,
            kind: 'overlay',
            prefix: mount.prefix,
            hidden: mount.hidden,
            readonly: mount.layers.every((layer) => layer.readonly),
            layers: mount.layers.map((layer) => ({
              id: layer.id,
              providerId: layer.provider.id,
              providerKind: layer.provider.kind,
              readonly: layer.readonly,
              promoteTarget: layer.promoteTarget,
              scopeTag: layer.scopeTag,
            })),
          }
        : {
            id: mount.id,
            kind: 'direct',
            prefix: mount.prefix,
            hidden: mount.hidden,
            readonly: mount.readonly,
            providerId: mount.provider.id,
            providerKind: mount.provider.kind,
          },
    );
  }

  normalizePath(rawPath: string | undefined | null, allowRoot = false): string {
    return normalizeLogicalPath(rawPath, {
      allowRoot,
      stripPrefixes: this.pathStripPrefixes,
    });
  }

  private findMount(logicalPath: string): NormalizedMount | undefined {
    for (const mount of this.mounts) {
      if (isWithinPrefix(logicalPath, mount.prefix)) {
        return mount;
      }
    }
    return undefined;
  }

  private childMountsUnder(logicalDir: string, includeHidden: boolean): NormalizedMount[] {
    const dirPrefix = logicalDir === '' ? '' : `${logicalDir}/`;
    return this.mounts.filter((mount) => {
      if (mount.prefix === '' || mount.prefix === logicalDir) return false;
      if (!includeHidden && mount.hidden) return false;
      return logicalDir === '' ? true : mount.prefix.startsWith(dirPrefix);
    });
  }

  private async checkPolicy(input: {
    ctx: AccessContext;
    operation: AccessOperation;
    logicalPath: string;
    mount: NormalizedMount;
    layerId?: string;
    entry?: ProviderEntry;
  }): Promise<void> {
    const policyInput = {
      ctx: input.ctx,
      operation: input.operation,
      logicalPath: input.logicalPath,
      mountId: input.mount.id,
      layerId: input.layerId,
      entry: input.entry,
    };
    const globalDecision = await this.globalPolicy.check(policyInput);
    if (!globalDecision.allowed) {
      throw new VfsError('VFS_PERMISSION_DENIED', globalDecision.reason, {
        hint: globalDecision.hint,
      });
    }
    if (input.mount.policy) {
      const mountDecision = await input.mount.policy.check(policyInput);
      if (!mountDecision.allowed) {
        throw new VfsError('VFS_PERMISSION_DENIED', mountDecision.reason, {
          hint: mountDecision.hint,
        });
      }
    }
  }

  private async isAllowed(input: {
    ctx: AccessContext;
    operation: AccessOperation;
    logicalPath: string;
    mount: NormalizedMount;
    layerId?: string;
    entry?: ProviderEntry;
  }): Promise<boolean> {
    try {
      await this.checkPolicy(input);
      return true;
    } catch (error) {
      if (error instanceof VfsError && error.code === 'VFS_PERMISSION_DENIED') return false;
      throw error;
    }
  }

  private toNodeMeta(input: {
    mount: NormalizedMount;
    layer?: NormalizedOverlayLayer;
    provider: VfsProvider;
    logicalPath: string;
    relPath: string;
    entry: ProviderEntry;
    forceReadonly?: boolean;
  }): VfsNodeMeta {
    const readonly =
      input.forceReadonly === true ||
      input.entry.readonly === true ||
      (input.layer ? input.layer.readonly : input.mount.kind === 'direct' ? input.mount.readonly : true);
    const scopeTag =
      input.layer?.scopeTag ?? (input.mount.kind === 'direct' ? input.mount.scopeTag : undefined);

    const stableId = encodeStableId({
      m: input.mount.id,
      ...(input.layer ? { l: input.layer.id } : {}),
      p: input.relPath,
      ...(input.entry.providerFileId ? { f: input.entry.providerFileId } : {}),
      ...(input.entry.ownerId ? { o: input.entry.ownerId } : {}),
      ...(input.entry.scopeId !== undefined ? { s: input.entry.scopeId } : {}),
    });

    return {
      logicalPath: input.logicalPath,
      name: input.logicalPath === '' ? '' : basenameLogical(input.logicalPath),
      stableId,
      kind: input.entry.kind,
      size: input.entry.size,
      etag: input.entry.etag,
      mimeType: input.entry.mimeType,
      modifiedAt: input.entry.modifiedAt,
      readonly,
      hidden: input.mount.hidden,
      mountId: input.mount.id,
      layerId: input.layer?.id,
      scopeTag,
      ownerId: input.entry.ownerId,
      scopeId: input.entry.scopeId,
      providerKind: input.provider.kind,
      metadata: input.entry.metadata,
    };
  }

  private async resolvePath(
    ctx: AccessContext,
    rawPath: string,
    operation: AccessOperation,
    allowRoot = false,
  ): Promise<ResolvedTarget | null> {
    const logicalPath = this.normalizePath(rawPath, allowRoot);
    const mount = this.findMount(logicalPath);
    if (!mount) {
      // Check if logicalPath is a virtual parent directory of a child mount.
      const children = this.childMountsUnder(logicalPath, true);
      if (children.length > 0) {
        const firstChild = children[0]!;
        return {
          mount: firstChild,
          provider:
            firstChild.kind === 'direct' ? firstChild.provider : firstChild.layers[0]!.provider,
          logicalPath,
          relPath: '',
          entry: { relPath: '', kind: 'directory', readonly: true },
          readonly: true,
        };
      }
      return null;
    }

    const relPath = stripPrefix(logicalPath, mount.prefix);
    if (mount.kind === 'direct') {
      const entry = await mount.provider.stat(relPath, ctx);
      if (!entry) return null;
      await this.checkPolicy({ ctx, operation, logicalPath, mount, entry });
      return {
        mount,
        provider: mount.provider,
        logicalPath,
        relPath,
        entry,
        readonly: mount.readonly || entry.readonly === true,
      };
    }

    for (const layer of mount.layers) {
      const entry = await layer.provider.stat(relPath, ctx);
      if (!entry) continue;
      const allowed = await this.isAllowed({
        ctx,
        operation,
        logicalPath,
        mount,
        layerId: layer.id,
        entry,
      });
      if (!allowed) continue;
      return {
        mount,
        layer,
        provider: layer.provider,
        logicalPath,
        relPath,
        entry,
        readonly: layer.readonly || entry.readonly === true,
      };
    }

    return null;
  }

  private async resolveTargetById(
    ctx: AccessContext,
    stableId: string,
    operation: AccessOperation,
  ): Promise<ResolvedTarget> {
    const decoded = decodeStableId(stableId);
    const mount = this.mountById.get(decoded.m);
    if (!mount) {
      throw new VfsError('VFS_NOT_FOUND', 'File not found for the given file_id.');
    }

    let provider: VfsProvider;
    let layer: NormalizedOverlayLayer | undefined;
    let layerReadonly: boolean;

    if (mount.kind === 'direct') {
      provider = mount.provider;
      layerReadonly = mount.readonly;
    } else {
      layer = mount.layers.find((item) => item.id === decoded.l);
      if (!layer) {
        throw new VfsError('VFS_NOT_FOUND', 'File layer not found for the given file_id.');
      }
      provider = layer.provider;
      layerReadonly = layer.readonly;
    }

    const currentScope = ctx.scopeId ?? null;
    const isCrossScope =
      decoded.s !== undefined && decoded.s !== currentScope;
    const isCrossOwner =
      decoded.o !== undefined && decoded.o !== ctx.principal.id;

    if (isCrossOwner && ctx.principal.kind !== 'service') {
      throw new VfsError(
        'VFS_PERMISSION_DENIED',
        'Access denied: file belongs to another principal.',
      );
    }

    let readOptions: ProviderReadOptions | undefined;
    let forceReadonly = false;

    if (isCrossScope) {
      const granted = ctx.grants?.includes(stableId) === true;
      if (!granted || (operation !== 'read' && operation !== 'list')) {
        throw new VfsError(
          'VFS_PERMISSION_DENIED',
          operation === 'read' || operation === 'list'
            ? 'Cross-scope file access requires an explicit host grant.'
            : 'Cross-scope granted files are strictly read-only.',
        );
      }
      readOptions = {
        scopeOverride: decoded.s,
        ...(decoded.o ? { ownerOverride: decoded.o } : {}),
      };
      forceReadonly = true;
    }

    let entry: ProviderEntry | null = null;
    if (decoded.f && provider.resolveById && !readOptions) {
      entry = await provider.resolveById(decoded.f, ctx);
    }
    if (!entry) {
      entry = await provider.stat(decoded.p, ctx, readOptions);
    }
    if (!entry) {
      throw new VfsError('VFS_NOT_FOUND', 'File not found for the given file_id.');
    }

    const logicalPath = joinLogicalPath(mount.prefix, entry.relPath);
    await this.checkPolicy({
      ctx,
      operation,
      logicalPath,
      mount,
      layerId: layer?.id,
      entry,
    });

    return {
      mount,
      layer,
      provider,
      logicalPath,
      relPath: entry.relPath,
      entry,
      readonly: forceReadonly || layerReadonly || entry.readonly === true,
      readOptions,
    };
  }

  async stat(ctx: AccessContext, rawPath: string): Promise<VfsNodeMeta | null> {
    const resolved = await this.resolvePath(ctx, rawPath, 'read', true);
    if (!resolved) return null;
    return this.toNodeMeta({
      mount: resolved.mount,
      layer: resolved.layer,
      provider: resolved.provider,
      logicalPath: resolved.logicalPath,
      relPath: resolved.relPath,
      entry: resolved.entry,
      forceReadonly: resolved.readonly,
    });
  }

  async resolveById(ctx: AccessContext, stableId: string): Promise<VfsNodeMeta> {
    const resolved = await this.resolveTargetById(ctx, stableId, 'read');
    return this.toNodeMeta({
      mount: resolved.mount,
      layer: resolved.layer,
      provider: resolved.provider,
      logicalPath: resolved.logicalPath,
      relPath: resolved.relPath,
      entry: resolved.entry,
      forceReadonly: resolved.readonly,
    });
  }

  async read(
    ctx: AccessContext,
    locator: { filePath?: string; fileId?: string },
    options: { maxBytes?: number } = {},
  ): Promise<VfsReadResult> {
    if (Boolean(locator.filePath) === Boolean(locator.fileId)) {
      throw new VfsError(
        'VFS_INVALID_PATH',
        'Provide exactly one of filePath or fileId.',
      );
    }

    const resolved = locator.fileId
      ? await this.resolveTargetById(ctx, locator.fileId, 'read')
      : await this.resolvePath(ctx, locator.filePath!, 'read', false);

    if (!resolved) {
      throw new VfsError('VFS_NOT_FOUND', `File not found: "${locator.filePath ?? locator.fileId}".`);
    }
    if (resolved.entry.kind === 'directory') {
      throw new VfsError(
        'VFS_IS_DIRECTORY',
        `Path "${resolved.logicalPath}" is a directory; use list() instead.`,
      );
    }

    const { bytes, entry } = await resolved.provider.read(resolved.relPath, ctx, {
      ...resolved.readOptions,
      maxBytes: options.maxBytes,
    });

    const meta = this.toNodeMeta({
      mount: resolved.mount,
      layer: resolved.layer,
      provider: resolved.provider,
      logicalPath: resolved.logicalPath,
      relPath: resolved.relPath,
      entry,
      forceReadonly: resolved.readonly,
    });

    return { meta, bytes };
  }

  async readPrefix(
    ctx: AccessContext,
    locator: { filePath?: string; fileId?: string },
    maxBytes: number,
  ): Promise<{ meta: VfsNodeMeta; bytes: Uint8Array }> {
    if (Boolean(locator.filePath) === Boolean(locator.fileId)) {
      throw new VfsError('VFS_INVALID_PATH', 'Provide exactly one of filePath or fileId.');
    }
    const resolved = locator.fileId
      ? await this.resolveTargetById(ctx, locator.fileId, 'read')
      : await this.resolvePath(ctx, locator.filePath!, 'read', false);

    if (!resolved) {
      throw new VfsError('VFS_NOT_FOUND', `File not found: "${locator.filePath ?? locator.fileId}".`);
    }
    if (resolved.entry.kind === 'directory') {
      throw new VfsError('VFS_IS_DIRECTORY', `Path "${resolved.logicalPath}" is a directory.`);
    }

    const bytes = resolved.provider.readPrefix
      ? await resolved.provider.readPrefix(resolved.relPath, ctx, maxBytes, resolved.readOptions)
      : (
          await resolved.provider.read(resolved.relPath, ctx, {
            ...resolved.readOptions,
          })
        ).bytes.subarray(0, maxBytes);

    const meta = this.toNodeMeta({
      mount: resolved.mount,
      layer: resolved.layer,
      provider: resolved.provider,
      logicalPath: resolved.logicalPath,
      relPath: resolved.relPath,
      entry: resolved.entry,
      forceReadonly: resolved.readonly,
    });
    return { meta, bytes };
  }

  async readText(
    ctx: AccessContext,
    locator: { filePath?: string; fileId?: string },
    options: VfsReadTextOptions = {},
  ): Promise<VfsTextReadResult> {
    if (Boolean(locator.filePath) === Boolean(locator.fileId)) {
      throw new VfsError('VFS_INVALID_PATH', 'Provide exactly one of filePath or fileId.');
    }

    const resolved = locator.fileId
      ? await this.resolveTargetById(ctx, locator.fileId, 'read')
      : await this.resolvePath(ctx, locator.filePath!, 'read', false);

    if (!resolved) {
      throw new VfsError('VFS_NOT_FOUND', `File not found: "${locator.filePath ?? locator.fileId}".`);
    }
    if (resolved.entry.kind === 'directory') {
      throw new VfsError(
        'VFS_IS_DIRECTORY',
        `Path "${resolved.logicalPath}" is a directory; use LS instead.`,
      );
    }

    const statMeta = this.toNodeMeta({
      mount: resolved.mount,
      layer: resolved.layer,
      provider: resolved.provider,
      logicalPath: resolved.logicalPath,
      relPath: resolved.relPath,
      entry: resolved.entry,
      forceReadonly: resolved.readonly,
    });

    if (options.ifVersion && statMeta.etag && options.ifVersion === statMeta.etag) {
      return { meta: statMeta, kind: 'unchanged' };
    }
    if (options.metadataOnly) {
      return { meta: statMeta, kind: 'metadata' };
    }

    const maxTextBytes = options.maxTextBytes ?? DEFAULT_MAX_READ_TEXT_BYTES;
    const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    const hardReadLimit = Math.max(maxTextBytes, maxImageBytes);

    const { bytes, entry } = await resolved.provider.read(resolved.relPath, ctx, {
      ...resolved.readOptions,
      maxBytes: hardReadLimit,
    });

    const meta = this.toNodeMeta({
      mount: resolved.mount,
      layer: resolved.layer,
      provider: resolved.provider,
      logicalPath: resolved.logicalPath,
      relPath: resolved.relPath,
      entry,
      forceReadonly: resolved.readonly,
    });

    if (options.ifVersion && meta.etag && options.ifVersion === meta.etag) {
      return { meta, kind: 'unchanged' };
    }

    const mimeType = meta.mimeType ?? sniffMimeType(meta.logicalPath, bytes);
    const enrichedMeta: VfsNodeMeta = { ...meta, mimeType };

    if (isRasterImageMime(mimeType)) {
      if (bytes.byteLength > maxImageBytes) {
        throw new VfsError(
          'VFS_FILE_TOO_LARGE',
          `Image "${meta.logicalPath}" exceeds inline read limit (${bytes.byteLength} > ${maxImageBytes} bytes).`,
        );
      }
      return { meta: enrichedMeta, kind: 'image', bytes };
    }

    if (!looksLikeUtf8Text(bytes)) {
      return { meta: enrichedMeta, kind: 'binary' };
    }

    if (bytes.byteLength > maxTextBytes) {
      throw new VfsError(
        'VFS_FILE_TOO_LARGE',
        `Text file "${meta.logicalPath}" exceeds Read limit (${bytes.byteLength} > ${maxTextBytes} bytes).`,
      );
    }

    const offset = Math.max(1, options.offset ?? 1);
    const limit = Math.max(1, options.limit ?? 2000);
    const text = new TextDecoder('utf-8').decode(bytes);
    const lines = text.split('\n');
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const truncated = offset - 1 + limit < lines.length;

    return {
      meta: enrichedMeta,
      kind: 'text',
      content: slice.join('\n'),
      offset,
      limit,
      totalLines: lines.length,
      nextOffset: truncated ? offset + limit : null,
      truncated,
    };
  }

  async write(
    ctx: AccessContext,
    locator: { filePath?: string; fileId?: string },
    bytes: Uint8Array,
    options: { expectedEtag?: string | null; mimeType?: string } = {},
  ): Promise<{ meta: VfsNodeMeta; created: boolean }> {
    if (Boolean(locator.filePath) === Boolean(locator.fileId)) {
      throw new VfsError('VFS_INVALID_PATH', 'Provide exactly one of filePath or fileId.');
    }

    if (locator.fileId) {
      const resolved = await this.resolveTargetById(ctx, locator.fileId, 'write');
      if (resolved.readonly || !resolved.provider.write) {
        throw new VfsError(
          'VFS_READONLY',
          `Cannot write to read-only file "${resolved.logicalPath}".`,
        );
      }
      const written = await resolved.provider.write(resolved.relPath, bytes, ctx, {
        expectedEtag: options.expectedEtag,
        mimeType: options.mimeType,
      });
      return {
        meta: this.toNodeMeta({
          mount: resolved.mount,
          layer: resolved.layer,
          provider: resolved.provider,
          logicalPath: resolved.logicalPath,
          relPath: resolved.relPath,
          entry: written,
        }),
        created: false,
      };
    }

    const logicalPath = this.normalizePath(locator.filePath!, false);
    const mount = this.findMount(logicalPath);
    if (!mount) {
      throw new VfsError('VFS_NOT_FOUND', `No mount covers path "${logicalPath}".`);
    }
    const relPath = stripPrefix(logicalPath, mount.prefix);

    if (mount.kind === 'direct') {
      await this.checkPolicy({ ctx, operation: 'write', logicalPath, mount });
      if (mount.readonly || !mount.provider.write) {
        throw new VfsError('VFS_READONLY', `Mount "${mount.id}" is read-only.`);
      }
      const existed = (await mount.provider.stat(relPath, ctx)) !== null;
      const written = await mount.provider.write(relPath, bytes, ctx, {
        expectedEtag: options.expectedEtag,
        mimeType: options.mimeType,
      });
      return {
        meta: this.toNodeMeta({
          mount,
          provider: mount.provider,
          logicalPath,
          relPath,
          entry: written,
        }),
        created: !existed,
      };
    }

    // Overlay mount write resolution.
    let hitLayer: NormalizedOverlayLayer | undefined;
    let hitEntry: ProviderEntry | undefined;
    for (const layer of mount.layers) {
      const entry = await layer.provider.stat(relPath, ctx);
      if (entry) {
        hitLayer = layer;
        hitEntry = entry;
        break;
      }
    }

    if (!hitLayer) {
      // Creating a brand new file -> select the highest writable layer.
      const upperWritable = mount.layers.find((layer) => !layer.readonly && layer.provider.write);
      if (!upperWritable || !upperWritable.provider.write) {
        throw new VfsError('VFS_READONLY', `Overlay mount "${mount.id}" has no writable layer.`);
      }
      await this.checkPolicy({
        ctx,
        operation: 'write',
        logicalPath,
        mount,
        layerId: upperWritable.id,
      });
      const written = await upperWritable.provider.write(relPath, bytes, ctx, {
        expectedEtag: options.expectedEtag,
        mimeType: options.mimeType,
      });
      return {
        meta: this.toNodeMeta({
          mount,
          layer: upperWritable,
          provider: upperWritable.provider,
          logicalPath,
          relPath,
          entry: written,
        }),
        created: true,
      };
    }

    if (hitEntry?.kind === 'directory') {
      throw new VfsError('VFS_IS_DIRECTORY', `Cannot overwrite directory "${logicalPath}".`);
    }

    const upper = mount.layers[0]!;
    if (mount.writePolicy === 'upper-only') {
      if (hitLayer.id !== upper.id || upper.readonly || !upper.provider.write) {
        throw new VfsError(
          'VFS_READONLY',
          `File "${logicalPath}" resides in read-only or lower layer "${hitLayer.id}".`,
        );
      }
      await this.checkPolicy({
        ctx,
        operation: 'write',
        logicalPath,
        mount,
        layerId: upper.id,
        entry: hitEntry,
      });
      const written = await upper.provider.write(relPath, bytes, ctx, {
        expectedEtag: options.expectedEtag,
        mimeType: options.mimeType,
      });
      return {
        meta: this.toNodeMeta({
          mount,
          layer: upper,
          provider: upper.provider,
          logicalPath,
          relPath,
          entry: written,
        }),
        created: false,
      };
    }

    if (mount.writePolicy === 'copy-on-write' && hitLayer.readonly) {
      if (upper.readonly || !upper.provider.write) {
        throw new VfsError(
          'VFS_READONLY',
          `Cannot copy-on-write "${logicalPath}": upper layer "${upper.id}" is read-only.`,
        );
      }
      if (options.expectedEtag === null) {
        throw new VfsError(
          'VFS_ALREADY_EXISTS',
          `File "${logicalPath}" already exists in lower layer "${hitLayer.id}" (etag=${hitEntry?.etag ?? 'unknown'}).`,
        );
      }
      if (typeof options.expectedEtag === 'string' && hitEntry?.etag !== options.expectedEtag) {
        throw new VfsError(
          'VFS_ETAG_CONFLICT',
          `ETag mismatch for "${logicalPath}" (expected=${options.expectedEtag}, current=${hitEntry?.etag ?? 'null'}).`,
        );
      }
      await this.checkPolicy({
        ctx,
        operation: 'write',
        logicalPath,
        mount,
        layerId: upper.id,
        entry: hitEntry,
      });
      // Copy-on-write creates a new upper override without mutating the readonly lower layer.
      const written = await upper.provider.write(relPath, bytes, ctx, {
        expectedEtag: null,
        mimeType: options.mimeType,
      });
      return {
        meta: this.toNodeMeta({
          mount,
          layer: upper,
          provider: upper.provider,
          logicalPath,
          relPath,
          entry: written,
        }),
        created: false,
      };
    }

    // Default: 'edit-in-place-or-upper' (or copy-on-write targeting a writable layer).
    if (hitLayer.readonly || !hitLayer.provider.write) {
      throw new VfsError(
        'VFS_READONLY',
        `File "${logicalPath}" resides in read-only layer "${hitLayer.id}". Use Promote to publish changes explicitly.`,
      );
    }
    await this.checkPolicy({
      ctx,
      operation: 'write',
      logicalPath,
      mount,
      layerId: hitLayer.id,
      entry: hitEntry,
    });
    const written = await hitLayer.provider.write(relPath, bytes, ctx, {
      expectedEtag: options.expectedEtag,
      mimeType: options.mimeType,
    });
    return {
      meta: this.toNodeMeta({
        mount,
        layer: hitLayer,
        provider: hitLayer.provider,
        logicalPath,
        relPath,
        entry: written,
      }),
      created: false,
    };
  }

  async writeText(
    ctx: AccessContext,
    locator: { filePath?: string; fileId?: string },
    content: string,
    options: { expectedEtag?: string | null; mimeType?: string } = {},
  ): Promise<{ meta: VfsNodeMeta; created: boolean }> {
    const bytes = new TextEncoder().encode(content);
    return this.write(ctx, locator, bytes, options);
  }

  async editText(
    ctx: AccessContext,
    locator: { filePath?: string; fileId?: string },
    options: {
      expectedEtag: string;
      edits: readonly VfsEditOperation[];
      maxTextBytes?: number;
    },
  ): Promise<{ meta: VfsNodeMeta; appliedEdits: number }> {
    if (!options.edits.length) {
      throw new VfsError('VFS_EDIT_CONFLICT', 'At least one edit operation is required.');
    }
    const current = await this.read(ctx, locator, {
      maxBytes: options.maxTextBytes ?? DEFAULT_MAX_READ_TEXT_BYTES,
    });
    if (!looksLikeUtf8Text(current.bytes)) {
      throw new VfsError(
        'VFS_EDIT_CONFLICT',
        `Cannot apply text edits to binary file "${current.meta.logicalPath}".`,
      );
    }
    if (current.meta.etag !== options.expectedEtag) {
      throw new VfsError(
        'VFS_ETAG_CONFLICT',
        `ETag mismatch for "${current.meta.logicalPath}" (expected=${options.expectedEtag}, current=${current.meta.etag ?? 'null'}).`,
      );
    }

    let text = new TextDecoder('utf-8').decode(current.bytes);
    for (const edit of options.edits) {
      if (!edit.oldString) {
        throw new VfsError('VFS_EDIT_CONFLICT', 'old_string must be non-empty.');
      }
      if (edit.oldString === edit.newString) {
        throw new VfsError('VFS_EDIT_CONFLICT', 'old_string and new_string must differ.');
      }
      const firstIdx = text.indexOf(edit.oldString);
      if (firstIdx < 0) {
        throw new VfsError(
          'VFS_EDIT_CONFLICT',
          `old_string not found in "${current.meta.logicalPath}".`,
        );
      }
      if (edit.replaceAll) {
        text = text.split(edit.oldString).join(edit.newString);
      } else {
        const secondIdx = text.indexOf(edit.oldString, firstIdx + edit.oldString.length);
        if (secondIdx >= 0) {
          throw new VfsError(
            'VFS_EDIT_CONFLICT',
            `old_string matched multiple locations in "${current.meta.logicalPath}"; supply more surrounding context or set replace_all=true.`,
          );
        }
        text =
          text.slice(0, firstIdx) +
          edit.newString +
          text.slice(firstIdx + edit.oldString.length);
      }
    }

    const { meta } = await this.writeText(
      ctx,
      locator.fileId ? { fileId: locator.fileId } : { filePath: current.meta.logicalPath },
      text,
      { expectedEtag: options.expectedEtag },
    );
    return { meta, appliedEdits: options.edits.length };
  }

  async delete(
    ctx: AccessContext,
    rawPath: string,
    options: { expectedEtag?: string } = {},
  ): Promise<boolean> {
    const logicalPath = this.normalizePath(rawPath, false);
    const resolved = await this.resolvePath(ctx, logicalPath, 'delete', false);
    if (!resolved) return false;
    if (resolved.readonly || !resolved.provider.delete) {
      throw new VfsError('VFS_READONLY', `Cannot delete read-only file "${logicalPath}".`);
    }
    return resolved.provider.delete(resolved.relPath, ctx, {
      expectedEtag: options.expectedEtag,
    });
  }

  async list(
    ctx: AccessContext,
    rawDir?: string,
    options: VfsListOptions = {},
  ): Promise<VfsListResult> {
    const logicalDir = this.normalizePath(rawDir ?? '', true);
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT);
    const offset = options.cursor ? Math.max(0, Number.parseInt(options.cursor, 10) || 0) : 0;
    const includeHidden = options.includeHidden ?? false;

    const mount = this.findMount(logicalDir);
    const entriesMap = new Map<string, VfsNodeMeta>();
    let dirFound = logicalDir === '';

    if (mount) {
      const relDir = stripPrefix(logicalDir, mount.prefix);
      if (mount.kind === 'direct') {
        await this.checkPolicy({ ctx, operation: 'list', logicalPath: logicalDir, mount });
        const stat = relDir === '' ? { relPath: '', kind: 'directory' as const } : await mount.provider.stat(relDir, ctx);
        if (stat) {
          if (stat.kind !== 'directory') {
            throw new VfsError('VFS_NOT_A_DIRECTORY', `Path "${logicalDir}" is not a directory.`);
          }
          dirFound = true;
          const items = await mount.provider.list(relDir, ctx);
          for (const entry of items) {
            const childLogical = joinLogicalPath(mount.prefix, entry.relPath);
            // Skip items shadowed by a more specific mount.
            const ownerMount = this.findMount(childLogical);
            if (ownerMount && ownerMount.id !== mount.id) continue;
            const allowed = await this.isAllowed({
              ctx,
              operation: 'list',
              logicalPath: childLogical,
              mount,
              entry,
            });
            if (!allowed) continue;
            entriesMap.set(
              childLogical,
              this.toNodeMeta({
                mount,
                provider: mount.provider,
                logicalPath: childLogical,
                relPath: entry.relPath,
                entry,
              }),
            );
          }
        }
      } else {
        await this.checkPolicy({ ctx, operation: 'list', logicalPath: logicalDir, mount });
        let sawFile = false;
        for (const layer of mount.layers) {
          const stat = relDir === '' ? { relPath: '', kind: 'directory' as const } : await layer.provider.stat(relDir, ctx);
          if (!stat) continue;
          if (stat.kind === 'file') {
            sawFile = true;
            continue;
          }
          dirFound = true;
          const items = await layer.provider.list(relDir, ctx);
          for (const entry of items) {
            const childLogical = joinLogicalPath(mount.prefix, entry.relPath);
            if (entriesMap.has(childLogical)) continue;
            const ownerMount = this.findMount(childLogical);
            if (ownerMount && ownerMount.id !== mount.id) continue;
            const allowed = await this.isAllowed({
              ctx,
              operation: 'list',
              logicalPath: childLogical,
              mount,
              layerId: layer.id,
              entry,
            });
            if (!allowed) continue;
            entriesMap.set(
              childLogical,
              this.toNodeMeta({
                mount,
                layer,
                provider: layer.provider,
                logicalPath: childLogical,
                relPath: entry.relPath,
                entry,
              }),
            );
          }
        }
        if (!dirFound && sawFile) {
          throw new VfsError('VFS_NOT_A_DIRECTORY', `Path "${logicalDir}" is not a directory.`);
        }
      }
    }

    // Synthesize direct child mount directories under logicalDir.
    const childMounts = this.childMountsUnder(logicalDir, includeHidden);
    const dirPrefix = logicalDir === '' ? '' : `${logicalDir}/`;
    for (const childMount of childMounts) {
      dirFound = true;
      const remainder = logicalDir === '' ? childMount.prefix : childMount.prefix.slice(dirPrefix.length);
      const firstSegment = remainder.split('/')[0]!;
      const childLogical = logicalDir === '' ? firstSegment : `${logicalDir}/${firstSegment}`;
      if (!entriesMap.has(childLogical)) {
        const provider =
          childMount.kind === 'direct' ? childMount.provider : childMount.layers[0]!.provider;
        entriesMap.set(
          childLogical,
          this.toNodeMeta({
            mount: childMount,
            layer: childMount.kind === 'overlay' ? childMount.layers[0] : undefined,
            provider,
            logicalPath: childLogical,
            relPath: '',
            entry: { relPath: '', kind: 'directory', readonly: true },
            forceReadonly: true,
          }),
        );
      }
    }

    if (!dirFound) {
      throw new VfsError('VFS_NOT_FOUND', `Directory not found: "${logicalDir}".`);
    }

    const sorted = [...entriesMap.values()].sort((a, b) =>
      a.logicalPath.localeCompare(b.logicalPath),
    );
    const page = sorted.slice(offset, offset + limit);
    const hasMore = offset + limit < sorted.length;
    return {
      entries: page,
      hasMore,
      nextCursor: hasMore ? String(offset + limit) : null,
    };
  }

  /**
   * Recursively collect all accessible files under `rawRoot` (default workspace root).
   * Hidden mounts are skipped unless `includeHidden: true` or `rawRoot` directly addresses them.
   */
  async walkFiles(
    ctx: AccessContext,
    rawRoot?: string,
    options: { includeHidden?: boolean; maxFiles?: number } = {},
  ): Promise<VfsNodeMeta[]> {
    const logicalRoot = this.normalizePath(rawRoot ?? '', true);
    const rootMount = this.findMount(logicalRoot);
    const includeHidden = options.includeHidden ?? (rootMount?.hidden === true);
    const maxFiles = options.maxFiles ?? 10_000;

    if (logicalRoot !== '') {
      const rootStat = await this.stat(ctx, logicalRoot);
      if (rootStat?.kind === 'file') {
        return [rootStat];
      }
    }

    const results: VfsNodeMeta[] = [];
    const visitedDirs = new Set<string>();

    const walkDir = async (dirPath: string): Promise<void> => {
      if (visitedDirs.has(dirPath)) return;
      visitedDirs.add(dirPath);

      let cursor: string | undefined;
      do {
        const page = await this.list(ctx, dirPath, {
          limit: MAX_LIST_LIMIT,
          cursor,
          includeHidden,
        });
        for (const entry of page.entries) {
          if (entry.kind === 'directory') {
            await walkDir(entry.logicalPath);
          } else {
            results.push(entry);
            if (results.length > maxFiles) {
              throw new VfsError(
                'VFS_QUOTA_EXCEEDED',
                `Directory walk exceeded file limit (${maxFiles}).`,
              );
            }
          }
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    };

    await walkDir(logicalRoot);
    results.sort((a, b) => a.logicalPath.localeCompare(b.logicalPath));
    return results;
  }

  async glob(
    ctx: AccessContext,
    pattern: string,
    options: VfsGlobOptions = {},
  ): Promise<VfsGlobResult> {
    if (!pattern || !pattern.trim()) {
      throw new VfsError('VFS_INVALID_PATH', 'Glob pattern must be non-empty.');
    }
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT);
    const offset = options.cursor ? Math.max(0, Number.parseInt(options.cursor, 10) || 0) : 0;

    const cleanPattern = pattern.trim().replace(/^\.\//, '');
    // If path omitted and pattern explicitly targets a hidden mount prefix (e.g. ".session/**/*.md"),
    // infer search root from that mount so hidden mounts remain naturally queryable.
    let basePath = options.path ? this.normalizePath(options.path, true) : '';
    if (!options.path) {
      for (const mount of this.mounts) {
        if (mount.hidden && mount.prefix && isWithinPrefix(cleanPattern.split('*')[0]!.replace(/\/$/, ''), mount.prefix)) {
          basePath = mount.prefix;
          break;
        }
      }
    }

    let files: VfsNodeMeta[];
    try {
      files = await this.walkFiles(ctx, basePath, { includeHidden: options.includeHidden });
    } catch (error) {
      if (error instanceof VfsError && error.code === 'VFS_NOT_FOUND') {
        return { matches: [], hasMore: false, nextCursor: null };
      }
      throw error;
    }

    const matcher = globToRegExp(cleanPattern);
    const relativeMatcher =
      basePath && cleanPattern.startsWith(`${basePath}/`)
        ? globToRegExp(cleanPattern.slice(basePath.length + 1))
        : matcher;

    const matched = files.filter((file) => {
      if (matcher.test(file.logicalPath)) return true;
      if (basePath && isWithinPrefix(file.logicalPath, basePath)) {
        const rel = stripPrefix(file.logicalPath, basePath);
        if (relativeMatcher.test(rel)) return true;
      }
      return false;
    });

    const page = matched.slice(offset, offset + limit);
    const hasMore = offset + limit < matched.length;
    return {
      matches: page,
      hasMore,
      nextCursor: hasMore ? String(offset + limit) : null,
    };
  }

  async grep(
    ctx: AccessContext,
    pattern: string,
    options: VfsGrepOptions = {},
  ): Promise<VfsGrepResult> {
    if (!pattern) {
      throw new VfsError('VFS_INVALID_PATH', 'Grep pattern must be non-empty.');
    }
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, options.caseSensitive === false ? 'i' : '');
    } catch (error) {
      throw new VfsError('VFS_INVALID_PATH', `Invalid regular expression "${pattern}".`, {
        cause: error,
      });
    }

    const limit = Math.min(Math.max(options.limit ?? DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT);
    const offset = options.cursor ? Math.max(0, Number.parseInt(options.cursor, 10) || 0) : 0;
    const maxFileBytes = options.maxFileBytes ?? DEFAULT_GREP_MAX_FILE_BYTES;
    const maxScanBytes = options.maxScanBytes ?? DEFAULT_GREP_MAX_SCAN_BYTES;
    const basePath = options.path ? this.normalizePath(options.path, true) : '';

    let files: VfsNodeMeta[];
    try {
      files = await this.walkFiles(ctx, basePath, { includeHidden: options.includeHidden });
    } catch (error) {
      if (error instanceof VfsError && error.code === 'VFS_NOT_FOUND') {
        return { matches: [], skipped: [], scannedBytes: 0, hasMore: false, nextCursor: null };
      }
      throw error;
    }

    const globMatcher = options.glob ? globToRegExp(options.glob) : null;
    const matches: VfsGrepMatch[] = [];
    const skipped: VfsGrepResult['skipped'] = [];
    let scannedBytes = 0;

    for (const file of files) {
      if (globMatcher) {
        const rel = basePath && isWithinPrefix(file.logicalPath, basePath)
          ? stripPrefix(file.logicalPath, basePath)
          : file.logicalPath;
        if (!globMatcher.test(file.logicalPath) && !globMatcher.test(rel) && !globMatcher.test(file.name)) {
          continue;
        }
      }
      if (file.size !== undefined && file.size > maxFileBytes) {
        skipped.push({ logicalPath: file.logicalPath, reason: 'file_too_large' });
        continue;
      }
      if (file.size !== undefined && scannedBytes + file.size > maxScanBytes) {
        skipped.push({ logicalPath: file.logicalPath, reason: 'scan_byte_limit' });
        continue;
      }

      const { bytes, meta } = await this.read(ctx, { fileId: file.stableId }, { maxBytes: maxFileBytes });
      if (!looksLikeUtf8Text(bytes)) {
        skipped.push({ logicalPath: meta.logicalPath, reason: 'binary' });
        continue;
      }
      if (scannedBytes + bytes.byteLength > maxScanBytes) {
        skipped.push({ logicalPath: meta.logicalPath, reason: 'scan_byte_limit' });
        continue;
      }
      scannedBytes += bytes.byteLength;

      const lines = new TextDecoder('utf-8').decode(bytes).split('\n');
      for (let idx = 0; idx < lines.length; idx += 1) {
        const lineText = lines[idx]!;
        if (regex.test(lineText)) {
          matches.push({
            logicalPath: meta.logicalPath,
            stableId: meta.stableId,
            etag: meta.etag,
            line: idx + 1,
            text: lineText.slice(0, 2000),
          });
        }
      }
    }

    const page = matches.slice(offset, offset + limit);
    const hasMore = offset + limit < matches.length;
    return {
      matches: page,
      hasMore,
      nextCursor: hasMore ? String(offset + limit) : null,
      skipped,
      scannedBytes,
    };
  }

  /**
   * Explicitly promote a file (text or binary) across mounts or layers — e.g., from
   * `.session/` scratch or a private overlay layer into a protected `shared` layer.
   */
  async promote(ctx: AccessContext, input: PromoteInput): Promise<PromoteReceipt> {
    if (Boolean(input.sourcePath) === Boolean(input.sourceFileId)) {
      throw new VfsError(
        'VFS_INVALID_PATH',
        'Provide exactly one of sourcePath or sourceFileId for promote().',
      );
    }

    const source = await this.read(
      ctx,
      input.sourceFileId ? { fileId: input.sourceFileId } : { filePath: input.sourcePath },
      { maxBytes: input.maxBytes },
    );

    const targetLogical = this.normalizePath(input.targetPath, false);
    const targetMount = this.findMount(targetLogical);
    if (!targetMount) {
      throw new VfsError('VFS_NOT_FOUND', `No mount covers target path "${targetLogical}".`);
    }
    if (targetMount.hidden) {
      throw new VfsError(
        'VFS_INVALID_PATH',
        `Cannot promote files into hidden scratch mount "${targetMount.id}".`,
      );
    }

    const targetRel = stripPrefix(targetLogical, targetMount.prefix);
    const expectedTargetEtag =
      input.expectedTargetEtag === undefined ? null : input.expectedTargetEtag;

    let targetProvider: VfsProvider;
    let targetLayer: NormalizedOverlayLayer | undefined;

    if (targetMount.kind === 'direct') {
      if (!targetMount.promoteTarget || !targetMount.provider.write) {
        throw new VfsError(
          'VFS_READONLY',
          `Mount "${targetMount.id}" does not allow promote targets.`,
        );
      }
      await this.checkPolicy({
        ctx,
        operation: 'promote',
        logicalPath: targetLogical,
        mount: targetMount,
      });
      targetProvider = targetMount.provider;
    } else {
      if (input.targetLayerId) {
        targetLayer = targetMount.layers.find((layer) => layer.id === input.targetLayerId);
        if (!targetLayer) {
          throw new VfsError(
            'VFS_NOT_FOUND',
            `Target layer "${input.targetLayerId}" not found in overlay mount "${targetMount.id}".`,
          );
        }
      } else {
        targetLayer = targetMount.layers.find((layer) => layer.promoteTarget && layer.provider.write);
      }
      if (!targetLayer || !targetLayer.promoteTarget || !targetLayer.provider.write) {
        throw new VfsError(
          'VFS_READONLY',
          `Target layer "${input.targetLayerId ?? 'default'}" in mount "${targetMount.id}" does not allow promotion.`,
        );
      }
      await this.checkPolicy({
        ctx,
        operation: 'promote',
        logicalPath: targetLogical,
        mount: targetMount,
        layerId: targetLayer.id,
      });
      targetProvider = targetLayer.provider;
    }

    const existedBefore = (await targetProvider.stat(targetRel, ctx)) !== null;
    const written = await targetProvider.write!(targetRel, source.bytes, ctx, {
      expectedEtag: expectedTargetEtag,
      mimeType: source.meta.mimeType,
    });

    const targetMeta = this.toNodeMeta({
      mount: targetMount,
      layer: targetLayer,
      provider: targetProvider,
      logicalPath: targetLogical,
      relPath: targetRel,
      entry: written,
    });

    let sourceDeleted = false;
    if (input.deleteSource && !source.meta.readonly) {
      try {
        sourceDeleted = await this.delete(ctx, source.meta.logicalPath, {
          expectedEtag: source.meta.etag,
        });
      } catch (error) {
        // If the source changed concurrently after copy, preserve the promoted target and report sourceDeleted=false.
        if (!(error instanceof VfsError) || error.code !== 'VFS_ETAG_CONFLICT') {
          throw error;
        }
      }
    }

    return {
      source: source.meta,
      target: targetMeta,
      created: !existedBefore,
      sourceDeleted,
    };
  }
}
