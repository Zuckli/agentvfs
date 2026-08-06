export type VfsErrorCode =
  | 'VFS_INVALID_PATH'
  | 'VFS_PATH_ESCAPE'
  | 'VFS_SYMLINK_FORBIDDEN'
  | 'VFS_HARDLINK_FORBIDDEN'
  | 'VFS_NOT_FOUND'
  | 'VFS_ALREADY_EXISTS'
  | 'VFS_IS_DIRECTORY'
  | 'VFS_NOT_A_DIRECTORY'
  | 'VFS_ETAG_CONFLICT'
  | 'VFS_READONLY'
  | 'VFS_PERMISSION_DENIED'
  | 'VFS_QUOTA_EXCEEDED'
  | 'VFS_FILE_TOO_LARGE'
  | 'VFS_PATH_AMBIGUOUS'
  | 'VFS_EDIT_CONFLICT'
  | 'VFS_VIEW_BUSY'
  | 'VFS_LEASE_EXPIRED'
  | 'VFS_CONTENT_CHANGED'
  | 'VFS_INVALID_CONFIG'
  | 'VFS_UNSUPPORTED_OPERATION';

export interface VfsErrorOptions {
  retryable?: boolean;
  hint?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

const DEFAULT_HINTS: Partial<Record<VfsErrorCode, string>> = {
  VFS_INVALID_PATH:
    'Use a workspace-relative POSIX path without leading "/", backslashes, or ".." segments.',
  VFS_PATH_ESCAPE: 'Paths must remain strictly inside the mounted logical root.',
  VFS_SYMLINK_FORBIDDEN: 'Symbolic links are forbidden inside AgentVFS boundaries.',
  VFS_HARDLINK_FORBIDDEN: 'Hardlinked files (nlink > 1) are rejected during sandbox commits.',
  VFS_NOT_FOUND: 'Verify the path with LS or Glob, or create a new file with Write(etag: null).',
  VFS_ALREADY_EXISTS:
    'The target file already exists. Read it first and pass its exact etag to overwrite.',
  VFS_ETAG_CONFLICT:
    'The file changed since your last Read. Read it again and retry with the latest etag.',
  VFS_READONLY:
    'This mount or layer is read-only. Write to a writable layer or use Promote for explicit publishing.',
  VFS_PERMISSION_DENIED:
    'The current access context is not authorized for this operation.',
  VFS_VIEW_BUSY: 'Another active sandbox lease is currently holding this view.',
  VFS_LEASE_EXPIRED: 'The sandbox view lease expired or was released; prepare a fresh view.',
  VFS_CONTENT_CHANGED: 'A sandbox file changed while being read for commit; retry after settlement.',
};

export class VfsError extends Error {
  readonly code: VfsErrorCode;
  readonly retryable: boolean;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(code: VfsErrorCode, message: string, options: VfsErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'VfsError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.hint = options.hint ?? DEFAULT_HINTS[code];
    this.details = options.details;
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function isVfsError(error: unknown, code?: VfsErrorCode): error is VfsError {
  if (!(error instanceof VfsError)) return false;
  return code === undefined ? true : error.code === code;
}
