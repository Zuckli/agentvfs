import { VfsError } from './errors.js';
import { normalizeLogicalPath } from './path.js';

export const STABLE_ID_PREFIX = 'vfs1:';

export interface StableIdPayload {
  /** Mount ID */
  m: string;
  /** Optional Overlay layer ID */
  l?: string;
  /** Relative path within mount/layer */
  p: string;
  /** Optional provider-issued stable file ID */
  f?: string;
  /** Optional owner user/agent ID for cross-scope grant verification */
  o?: string;
  /** Optional scope ID where the file resides */
  s?: string | null;
}

export function encodeStableId(payload: StableIdPayload): string {
  const clean: StableIdPayload = {
    m: payload.m,
    p: normalizeLogicalPath(payload.p, { allowRoot: true }),
    ...(payload.l !== undefined ? { l: payload.l } : {}),
    ...(payload.f !== undefined ? { f: payload.f } : {}),
    ...(payload.o !== undefined ? { o: payload.o } : {}),
    ...(payload.s !== undefined ? { s: payload.s } : {}),
  };
  const encoded = Buffer.from(JSON.stringify(clean), 'utf8').toString('base64url');
  return `${STABLE_ID_PREFIX}${encoded}`;
}

export function decodeStableId(stableId: string): StableIdPayload {
  if (typeof stableId !== 'string' || !stableId.startsWith(STABLE_ID_PREFIX)) {
    throw new VfsError('VFS_INVALID_PATH', 'Malformed stable file ID.');
  }
  const body = stableId.slice(STABLE_ID_PREFIX.length);
  if (!body || body.length > 4096) {
    throw new VfsError('VFS_INVALID_PATH', 'Malformed stable file ID.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new VfsError('VFS_INVALID_PATH', 'Unable to decode stable file ID.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VfsError('VFS_INVALID_PATH', 'Invalid stable file ID payload.');
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.m !== 'string' || !record.m || typeof record.p !== 'string') {
    throw new VfsError('VFS_INVALID_PATH', 'Invalid stable file ID payload.');
  }
  return {
    m: record.m,
    p: normalizeLogicalPath(record.p, { allowRoot: true }),
    ...(typeof record.l === 'string' ? { l: record.l } : {}),
    ...(typeof record.f === 'string' ? { f: record.f } : {}),
    ...(typeof record.o === 'string' ? { o: record.o } : {}),
    ...(record.s === null || typeof record.s === 'string' ? { s: record.s } : {}),
  };
}
