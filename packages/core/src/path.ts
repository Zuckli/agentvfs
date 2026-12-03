import { VfsError } from './errors.js';

export const MAX_LOGICAL_PATH_LENGTH = 1024;
export const MAX_PATH_SEGMENT_LENGTH = 255;

export interface NormalizePathOptions {
  /** Whether root ("", ".") is permitted. Defaults to false. */
  allowRoot?: boolean;
  /** Optional prefix aliases to strip before validation (e.g. "/workspace/work/"). */
  stripPrefixes?: readonly string[];
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 0x20) return true;
  }
  return false;
}

/**
 * Normalize an agent-facing logical path into a canonical relative POSIX path.
 * Root is represented as "" when `allowRoot` is true.
 */
export function normalizeLogicalPath(
  rawInput: string | undefined | null,
  options: NormalizePathOptions = {},
): string {
  const allowRoot = options.allowRoot ?? false;
  if (rawInput === undefined || rawInput === null) {
    if (allowRoot) return '';
    throw new VfsError('VFS_INVALID_PATH', 'A non-empty relative logical path is required.');
  }
  if (typeof rawInput !== 'string') {
    throw new VfsError('VFS_INVALID_PATH', 'Logical path must be a string.');
  }

  let candidate = rawInput.trim();
  if (options.stripPrefixes) {
    for (const prefix of options.stripPrefixes) {
      if (candidate === prefix || candidate === prefix.replace(/\/+$/, '')) {
        candidate = '';
        break;
      }
      if (candidate.startsWith(prefix)) {
        candidate = candidate.slice(prefix.length);
        break;
      }
    }
  }

  if (candidate === '' || candidate === '.' || candidate === './') {
    if (allowRoot) return '';
    throw new VfsError('VFS_INVALID_PATH', 'A non-empty file path is required.');
  }

  if (candidate.startsWith('./')) {
    candidate = candidate.slice(2);
  }

  if (candidate.length > MAX_LOGICAL_PATH_LENGTH) {
    throw new VfsError(
      'VFS_INVALID_PATH',
      `Logical path exceeds maximum length of ${MAX_LOGICAL_PATH_LENGTH} characters.`,
    );
  }

  if (
    candidate.includes('\\') ||
    candidate.includes('\0') ||
    candidate.startsWith('/') ||
    /^[A-Za-z]:/.test(candidate) ||
    hasControlChars(candidate)
  ) {
    throw new VfsError(
      'VFS_INVALID_PATH',
      `Invalid logical path "${candidate}": must be relative POSIX without leading "/", drive letters, backslashes, or control characters.`,
    );
  }

  // Strip a single trailing slash for directory convenience only if non-empty.
  const withoutTrailing = candidate.replace(/\/+$/, '');
  if (!withoutTrailing) {
    if (allowRoot) return '';
    throw new VfsError('VFS_INVALID_PATH', 'A non-empty file path is required.');
  }

  const segments = withoutTrailing.split('/');
  for (const segment of segments) {
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      segment.length > MAX_PATH_SEGMENT_LENGTH
    ) {
      throw new VfsError(
        'VFS_INVALID_PATH',
        `Invalid segment "${segment}" in logical path "${rawInput}".`,
      );
    }
  }

  return segments.join('/');
}

export function normalizeMountPrefix(prefix: string): string {
  if (prefix === '' || prefix === '/' || prefix === '.') return '';
  return normalizeLogicalPath(prefix.replace(/^\/+/, ''), { allowRoot: true });
}

export function splitLogicalPath(logicalPath: string): string[] {
  if (!logicalPath) return [];
  return logicalPath.split('/');
}

export function joinLogicalPath(...parts: ReadonlyArray<string | undefined>): string {
  const nonEmpty: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    const normalized = normalizeLogicalPath(part, { allowRoot: true });
    if (normalized) nonEmpty.push(normalized);
  }
  return nonEmpty.join('/');
}

export function dirnameLogical(logicalPath: string): string {
  if (!logicalPath) return '';
  const idx = logicalPath.lastIndexOf('/');
  return idx < 0 ? '' : logicalPath.slice(0, idx);
}

export function basenameLogical(logicalPath: string): string {
  if (!logicalPath) return '';
  const idx = logicalPath.lastIndexOf('/');
  return idx < 0 ? logicalPath : logicalPath.slice(idx + 1);
}

export function extnameLogical(logicalPath: string): string {
  const base = basenameLogical(logicalPath);
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx).toLowerCase();
}

export function isWithinPrefix(logicalPath: string, prefix: string): boolean {
  if (prefix === '') return true;
  return logicalPath === prefix || logicalPath.startsWith(`${prefix}/`);
}

export function stripPrefix(logicalPath: string, prefix: string): string {
  if (prefix === '') return logicalPath;
  if (logicalPath === prefix) return '';
  if (logicalPath.startsWith(`${prefix}/`)) return logicalPath.slice(prefix.length + 1);
  throw new VfsError('VFS_PATH_ESCAPE', `Path "${logicalPath}" is outside prefix "${prefix}".`);
}

/**
 * Compile a POSIX glob pattern (*, **, ?) into an anchored RegExp.
 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/^\.\//, '');
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    if ('\\.^$+()[]{}|'.includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
    i += 1;
  }
  regex += '$';
  return new RegExp(regex);
}

export function matchGlob(logicalPath: string, pattern: string): boolean {
  return globToRegExp(pattern).test(logicalPath);
}

export function assertSafeIdentifier(value: string, label: string): string {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 256 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    hasControlChars(trimmed)
  ) {
    throw new VfsError('VFS_INVALID_PATH', `Invalid ${label} identifier.`);
  }
  return trimmed;
}
