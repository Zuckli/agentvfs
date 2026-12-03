export interface AccessPrincipal {
  kind: 'user' | 'agent' | 'service';
  id: string;
}

/**
 * Trusted host-owned access context. Must NEVER be parsed directly from LLM tool arguments.
 */
export interface AccessContext {
  workspaceId: string;
  principal: AccessPrincipal;
  tenantId?: string;
  /** Optional sub-scope key (e.g., scenario, branch, or project ID). Null means default scope. */
  scopeId?: string | null;
  /** Current session / thread ID. */
  sessionId?: string;
  /** Root session ID shared by parent and child sub-agents for `.session/` collaboration. */
  rootSessionId?: string;
  /** Explicit host-issued read-only stable file IDs permitted across scopes for the same owner. */
  grants?: readonly string[];
  /** Optional host-defined attributes forwarded to custom providers and policies. */
  attributes?: Readonly<Record<string, unknown>>;
}

export type ProviderKind =
  | 'posix-dir'
  | 'memory'
  | 'object-store'
  | 'database'
  | 'git'
  | 'virtual-api'
  | (string & {});

export interface ProviderCapabilities {
  read: boolean;
  write: boolean;
  delete: boolean;
  list: boolean;
  metadataOnly: boolean;
  byteRange: boolean;
  cas: boolean;
  binary: boolean;
  directories: boolean;
}

export interface ProviderEntry {
  /** Path relative to this provider's mount root (canonical POSIX, no leading "/"). */
  relPath: string;
  kind: 'file' | 'directory';
  size?: number;
  etag?: string;
  mimeType?: string;
  modifiedAt?: string;
  /** Optional provider-managed stable ID. */
  providerFileId?: string;
  readonly?: boolean;
  ownerId?: string;
  scopeId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ProviderReadOptions {
  maxBytes?: number;
  /** Optional cross-scope read override passed by VirtualFileSystem only after verifying ctx.grants. */
  scopeOverride?: string | null;
  ownerOverride?: string;
}

export interface ProviderWriteOptions {
  /**
   * - `null`: create-only (throws VFS_ALREADY_EXISTS if file exists)
   * - `string`: compare-and-swap against current etag (throws VFS_ETAG_CONFLICT on mismatch)
   * - `undefined`: unconditional write (reserved for trusted internal operations)
   */
  expectedEtag?: string | null;
  mimeType?: string;
}

export interface ProviderDeleteOptions {
  expectedEtag?: string;
}

/**
 * Heterogeneous storage Service Provider Interface (SPI).
 * Implement this interface to mount local directories, object stores (S3/OSS),
 * databases, Git repos, or SaaS APIs into a single unified AgentVFS tree.
 */
export interface VfsProvider {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly capabilities: ProviderCapabilities;

  stat(
    relPath: string,
    ctx: AccessContext,
    options?: ProviderReadOptions,
  ): Promise<ProviderEntry | null>;
  list(relDir: string, ctx: AccessContext): Promise<ProviderEntry[]>;
  read(
    relPath: string,
    ctx: AccessContext,
    options?: ProviderReadOptions,
  ): Promise<{ bytes: Uint8Array; entry: ProviderEntry }>;
  readPrefix?(
    relPath: string,
    ctx: AccessContext,
    maxBytes: number,
    options?: ProviderReadOptions,
  ): Promise<Uint8Array>;
  write?(
    relPath: string,
    bytes: Uint8Array,
    ctx: AccessContext,
    options?: ProviderWriteOptions,
  ): Promise<ProviderEntry>;
  delete?(
    relPath: string,
    ctx: AccessContext,
    options?: ProviderDeleteOptions,
  ): Promise<boolean>;
  resolveById?(
    providerFileId: string,
    ctx: AccessContext,
  ): Promise<ProviderEntry | null>;
}

export type AccessOperation = 'read' | 'list' | 'write' | 'delete' | 'promote';

export type AccessDecision =
  | { allowed: true }
  | { allowed: false; reason: string; hint?: string };

export interface AccessPolicyInput {
  ctx: AccessContext;
  operation: AccessOperation;
  logicalPath: string;
  mountId: string;
  layerId?: string;
  entry?: ProviderEntry;
}

export interface AccessPolicy {
  check(input: AccessPolicyInput): AccessDecision | Promise<AccessDecision>;
}

export type OverlayWritePolicy = 'edit-in-place-or-upper' | 'copy-on-write' | 'upper-only';

export interface OverlayLayerConfig {
  id: string;
  provider: VfsProvider;
  /** Disables ordinary Write/Edit/Delete on this layer. */
  readonly?: boolean;
  /**
   * Whether explicit `promote()` may write into this layer.
   * Defaults to `!readonly` when omitted; set `readonly: true, promoteTarget: true`
   * to require explicit promotion (e.g. shared team directories).
   */
  promoteTarget?: boolean;
  /** Optional semantic tag surfaced in node metadata (e.g., "private", "shared"). */
  scopeTag?: string;
}

export interface DirectMountConfig {
  kind?: 'direct';
  id: string;
  prefix: string;
  provider: VfsProvider;
  readonly?: boolean;
  /** Hidden mounts are omitted from root LS/Glob/Grep unless explicitly addressed. */
  hidden?: boolean;
  /** Whether explicit `promote()` may target this mount. Defaults to `!readonly && !hidden`. */
  promoteTarget?: boolean;
  policy?: AccessPolicy;
  scopeTag?: string;
}

export interface OverlayMountConfig {
  kind: 'overlay';
  id: string;
  prefix: string;
  /** Ordered highest-priority (upper) to lowest-priority (lower). */
  layers: readonly OverlayLayerConfig[];
  writePolicy?: OverlayWritePolicy;
  hidden?: boolean;
  policy?: AccessPolicy;
}

export type MountConfig = DirectMountConfig | OverlayMountConfig;

export interface VfsNodeMeta {
  logicalPath: string;
  name: string;
  stableId: string;
  kind: 'file' | 'directory';
  size?: number;
  etag?: string;
  mimeType?: string;
  modifiedAt?: string;
  readonly: boolean;
  hidden: boolean;
  mountId: string;
  layerId?: string;
  scopeTag?: string;
  ownerId?: string;
  scopeId?: string | null;
  providerKind: ProviderKind;
  metadata?: Record<string, unknown>;
}

export interface VfsReadResult {
  meta: VfsNodeMeta;
  bytes: Uint8Array;
}

export interface VfsTextReadResult {
  meta: VfsNodeMeta;
  kind: 'text' | 'image' | 'binary' | 'metadata' | 'unchanged';
  content?: string;
  offset?: number;
  limit?: number;
  totalLines?: number;
  nextOffset?: number | null;
  truncated?: boolean;
  bytes?: Uint8Array;
}

export interface VfsListOptions {
  limit?: number;
  cursor?: string;
  includeHidden?: boolean;
}

export interface VfsListResult {
  entries: VfsNodeMeta[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface VfsGlobOptions {
  path?: string;
  limit?: number;
  cursor?: string;
  includeHidden?: boolean;
}

export interface VfsGlobResult {
  matches: VfsNodeMeta[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface VfsGrepOptions {
  path?: string;
  glob?: string;
  caseSensitive?: boolean;
  limit?: number;
  cursor?: string;
  maxFileBytes?: number;
  maxScanBytes?: number;
  includeHidden?: boolean;
}

export interface VfsGrepMatch {
  logicalPath: string;
  stableId: string;
  etag?: string;
  line: number;
  text: string;
}

export interface VfsGrepResult {
  matches: VfsGrepMatch[];
  skipped: Array<{ logicalPath: string; reason: 'file_too_large' | 'scan_byte_limit' | 'binary' }>;
  scannedBytes: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface VfsEditOperation {
  oldString: string;
  newString: string;
  replaceAll?: boolean;
}

export interface PromoteInput {
  sourcePath?: string;
  sourceFileId?: string;
  targetPath: string;
  /** Optional layer ID when targeting an overlay mount (e.g., "shared"). */
  targetLayerId?: string;
  /** `null` for create-only, exact etag for CAS overwrite, `undefined` for create-only default. */
  expectedTargetEtag?: string | null;
  deleteSource?: boolean;
  maxBytes?: number;
}

export interface PromoteReceipt {
  source: VfsNodeMeta;
  target: VfsNodeMeta;
  created: boolean;
  sourceDeleted: boolean;
}

export interface MountSummary {
  id: string;
  kind: 'direct' | 'overlay';
  prefix: string;
  hidden: boolean;
  readonly: boolean;
  layers?: Array<{
    id: string;
    providerId: string;
    providerKind: ProviderKind;
    readonly: boolean;
    promoteTarget: boolean;
    scopeTag?: string;
  }>;
  providerId?: string;
  providerKind?: ProviderKind;
}

export interface VirtualFileSystemOptions {
  mounts: readonly MountConfig[];
  policy?: AccessPolicy;
  /** Optional alias prefixes to strip from incoming logical paths (e.g. ["/workspace/work/"]). */
  pathStripPrefixes?: readonly string[];
}
