import { VfsError } from '@agentvfs/core';

export interface FormattedToolError {
  ok: false;
  error: {
    code: string;
    message: string;
    retryable: boolean;
    hint?: string;
    details?: Record<string, unknown>;
  };
}

/**
 * Redact accidental host filesystem paths from unexpected runtime errors before
 * returning feedback to an LLM.
 */
function scrubHostPaths(message: string): string {
  return message
    .replace(/(?:\/[A-Za-z0-9._-]+){3,}/g, '<redacted-path>')
    .replace(/[A-Za-z]:\\(?:[^\\\s]+\\){2,}[^\\\s]*/g, '<redacted-path>');
}

export function formatToolError(error: unknown): FormattedToolError {
  if (error instanceof VfsError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: scrubHostPaths(error.message),
        retryable: error.retryable,
        ...(error.hint ? { hint: error.hint } : {}),
        ...(error.details ? { details: error.details } : {}),
      },
    };
  }
  if (error instanceof Error) {
    return {
      ok: false,
      error: {
        code: 'VFS_TOOL_ERROR',
        message: scrubHostPaths(error.message),
        retryable: false,
      },
    };
  }
  return {
    ok: false,
    error: {
      code: 'VFS_TOOL_ERROR',
      message: 'Unexpected VFS tool error.',
      retryable: false,
    },
  };
}
