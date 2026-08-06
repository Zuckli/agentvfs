export type ViewMode = 'split-ro-work' | 'single-work';

export interface ViewManifestEntry {
  logicalPath: string;
  stableId: string;
  mountId: string;
  layerId?: string;
  etag: string;
  sha256: string;
  bytes: number;
  readonly: boolean;
  isScratch: boolean;
}

export interface ViewLeaseRecord {
  viewId: string;
  workspaceId: string;
  identityHash: string;
  generation: string;
  lease: string;
  mode: ViewMode;
  manifest: ViewManifestEntry[];
  scratchPrefixes: string[];
  released: boolean;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
}

/**
 * Pluggable lease persistence & locking SPI.
 * Ships with MemoryLeaseStore and FileLeaseStore; swap in PostgreSQL/Redis for multi-pod clusters.
 */
export interface LeaseStore {
  withViewLock<T>(viewId: string, work: () => Promise<T>): Promise<T>;
  get(viewId: string): Promise<ViewLeaseRecord | null>;
  upsert(record: ViewLeaseRecord): Promise<void>;
  release(viewId: string, identityHash: string, lease: string): Promise<boolean>;
  listExpired(cutoffIso: string, limit: number): Promise<ViewLeaseRecord[]>;
  deleteMany(viewIds: readonly string[]): Promise<void>;
}

export interface PrepareViewOptions {
  /** Explicit stable file IDs to materialize instead of the entire visible tree. */
  fileIds?: readonly string[];
  /** Explicit logical file/directory paths to materialize. */
  paths?: readonly string[];
  /** Hidden scratch mount prefixes materialized into workDir and synced automatically (e.g. ['.session']). */
  scratchPrefixes?: readonly string[];
  /**
   * - `split-ro-work` (default): formal files materialized into both `sourceDir` (for RO mount) and `workDir` (RW).
   * - `single-work`: single directory `workDir` with baseline manifest diffing.
   */
  mode?: ViewMode;
  maxFiles?: number;
  maxBytes?: number;
  leaseTtlMs?: number;
  /** Keep the previous generation directory inode when reusing a cleanly released view (warm Pod friendly). */
  reuseReleasedGeneration?: boolean;
}

export interface MaterializedView {
  contractVersion: 'agentvfs-sandbox.v1';
  viewId: string;
  generation: string;
  lease: string;
  expiresAt: string;
  mode: ViewMode;
  viewRoot: string;
  /** Read-only source snapshot directory (mount RO inside containers). */
  sourceDir: string;
  /** Writable sandbox execution directory (mount RW inside containers). */
  workDir: string;
  manifest: ViewManifestEntry[];
  scratchPrefixes: string[];
}

export interface DiffBucket {
  created: string[];
  modified: string[];
  deleted: string[];
}

export interface ViewDiffReport {
  viewId: string;
  formal: DiffBucket;
  scratch: DiffBucket;
  skippedSymlinks: string[];
  skippedHardlinks: string[];
  skippedQuota: string[];
}

export interface CommitViewOptions {
  viewId: string;
  lease: string;
  /** Formal workspace-relative paths to atomically validate and commit back to VFS. */
  paths: readonly string[];
  /** Whether to automatically merge changes under scratchPrefixes (defaults to true). */
  syncScratch?: boolean;
  /** Optional command exit code; non-zero blocks formal `paths` commit while retaining scratch sync. */
  commandExitCode?: number;
  /** Retain scratch delta sync when commandExitCode !== 0 (defaults to true). */
  retainOnFailure?: boolean;
  maxSingleFileBytes?: number;
  maxTotalBytes?: number;
}

export interface ScratchSyncReport {
  written: string[];
  deleted: string[];
  skippedConcurrentDeletes: string[];
  skippedSymlinks: string[];
  skippedHardlinks: string[];
  skippedQuota: string[];
}

export interface CommittedFileReceipt {
  logicalPath: string;
  stableId: string;
  etag?: string;
  bytes: number;
  writeState: 'created' | 'updated' | 'unchanged';
}

export interface CommitReceipt {
  viewId: string;
  generation: string;
  files: CommittedFileReceipt[];
  scratch: ScratchSyncReport;
}

export interface ViewGcOptions {
  /** Minimum age past `expiresAt` before removing a lease record and its directory (default 24h). */
  expiredGraceMs?: number;
  /** Minimum mtime age before removing an unreferenced orphan directory (default 24h). */
  orphanGraceMs?: number;
  nowMs?: number;
  maxBatch?: number;
}

export interface ViewGcReport {
  removedExpired: number;
  removedOrphans: number;
}
