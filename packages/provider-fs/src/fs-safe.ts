import { randomUUID } from 'node:crypto';
import { constants as fsConstants, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { VfsError } from '@agentvfs/core';

export const TEMP_FILE_PREFIX = '.agentvfs-tmp-';

export interface LockProvider {
  withLock<T>(key: string, work: () => Promise<T>): Promise<T>;
}

/**
 * In-process async key mutex. Swap with a Postgres/Redis LockProvider for multi-pod deployments.
 */
export class InMemoryLockProvider implements LockProvider {
  private readonly chains = new Map<string, Promise<void>>();

  async withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(
      () => current,
      () => current,
    );
    this.chains.set(key, chained);
    await previous.catch(() => undefined);
    try {
      return await work();
    } finally {
      release();
      if (this.chains.get(key) === chained) {
        this.chains.delete(key);
      }
    }
  }
}

export async function ensureRealRoot(rootDir: string, createIfMissing = true): Promise<string> {
  const abs = path.resolve(rootDir);
  if (createIfMissing) {
    await fs.mkdir(abs, { recursive: true, mode: 0o750 });
  }
  const st = await fs.lstat(abs).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      throw new VfsError('VFS_NOT_FOUND', 'Configured root directory does not exist.');
    }
    throw error;
  });
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new VfsError(
      'VFS_SYMLINK_FORBIDDEN',
      'Mount root must be a real directory, not a symbolic link.',
    );
  }
  return fs.realpath(abs);
}

export async function ensureNoSymlinkDirChain(
  realRoot: string,
  segments: readonly string[],
  mode = 0o750,
): Promise<string> {
  let cursor = realRoot;
  for (const segment of segments) {
    const next = path.join(cursor, segment);
    const existing = await fs.lstat(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw new VfsError(
          'VFS_SYMLINK_FORBIDDEN',
          `Symbolic link encountered along directory segment "${segment}".`,
        );
      }
      if (!existing.isDirectory()) {
        throw new VfsError(
          'VFS_NOT_A_DIRECTORY',
          `Path component "${segment}" is not a directory.`,
        );
      }
    } else {
      await fs.mkdir(next, { mode }).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
        const raced = await fs.lstat(next);
        if (raced.isSymbolicLink() || !raced.isDirectory()) {
          throw new VfsError(
            'VFS_SYMLINK_FORBIDDEN',
            `Unsafe directory segment "${segment}".`,
          );
        }
      });
    }
    const resolved = await fs.realpath(next);
    if (resolved !== next) {
      throw new VfsError(
        'VFS_SYMLINK_FORBIDDEN',
        `Directory "${segment}" resolved through a symbolic link.`,
      );
    }
    cursor = resolved;
  }
  return cursor;
}

export async function traverseExistingNoSymlink(
  realRoot: string,
  relPath: string,
): Promise<{ physicalPath: string; stat: Stats } | null> {
  const rootStat = await fs.lstat(realRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!rootStat) return null;
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new VfsError('VFS_SYMLINK_FORBIDDEN', 'Mount root must be a real directory.');
  }
  if (!relPath) {
    return { physicalPath: realRoot, stat: rootStat };
  }

  let cursor = realRoot;
  const segments = relPath.split('/');
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const next = path.join(cursor, seg);
    const st = await fs.lstat(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!st) return null;
    if (st.isSymbolicLink()) {
      throw new VfsError(
        'VFS_SYMLINK_FORBIDDEN',
        `Symbolic link is forbidden at "${relPath}".`,
      );
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      return null;
    }
    cursor = next;
    if (i === segments.length - 1) {
      return { physicalPath: cursor, stat: st };
    }
  }
  return null;
}

export async function readRegularFileNoFollow(
  physicalPath: string,
  logicalLabel: string,
  maxBytes?: number,
): Promise<{ bytes: Uint8Array; mtimeMs: number }> {
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(physicalPath, fsConstants.O_RDONLY | noFollow);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ELOOP') {
      throw new VfsError('VFS_SYMLINK_FORBIDDEN', `Symbolic link forbidden at "${logicalLabel}".`);
    }
    if (err.code === 'ENOENT') {
      throw new VfsError('VFS_NOT_FOUND', `File not found: "${logicalLabel}".`);
    }
    if (err.code === 'EISDIR') {
      throw new VfsError('VFS_IS_DIRECTORY', `Path "${logicalLabel}" is a directory.`);
    }
    throw error;
  }

  try {
    const stat = await fh.stat();
    if (stat.isDirectory()) {
      throw new VfsError('VFS_IS_DIRECTORY', `Path "${logicalLabel}" is a directory.`);
    }
    if (!stat.isFile()) {
      throw new VfsError('VFS_INVALID_PATH', `Path "${logicalLabel}" is not a regular file.`);
    }
    if (maxBytes !== undefined && stat.size > maxBytes) {
      throw new VfsError(
        'VFS_FILE_TOO_LARGE',
        `File "${logicalLabel}" exceeds configured read limit (${stat.size} > ${maxBytes} bytes).`,
      );
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < buf.byteLength) {
      const { bytesRead } = await fh.read(buf, offset, buf.byteLength - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const slice = offset === buf.byteLength ? buf : buf.subarray(0, offset);
    return { bytes: new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength), mtimeMs: stat.mtimeMs };
  } finally {
    await fh.close();
  }
}

export async function readRegularFilePrefixNoFollow(
  physicalPath: string,
  logicalLabel: string,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new VfsError('VFS_INVALID_PATH', 'maxBytes must be a positive safe integer.');
  }
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(physicalPath, fsConstants.O_RDONLY | noFollow);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ELOOP') {
      throw new VfsError('VFS_SYMLINK_FORBIDDEN', `Symbolic link forbidden at "${logicalLabel}".`);
    }
    if (err.code === 'ENOENT') {
      throw new VfsError('VFS_NOT_FOUND', `File not found: "${logicalLabel}".`);
    }
    throw error;
  }

  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw new VfsError('VFS_IS_DIRECTORY', `Path "${logicalLabel}" is not a regular file.`);
    }
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const { bytesRead } = await fh.read(buf, offset, len - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const slice = offset === len ? buf : buf.subarray(0, offset);
    return new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
  } finally {
    await fh.close();
  }
}

export async function atomicWriteRegularFile(
  parentRealDir: string,
  fileName: string,
  bytes: Uint8Array,
  logicalLabel: string,
  mode = 0o600,
): Promise<{ physicalPath: string; mtimeMs: number }> {
  const targetPath = path.join(parentRealDir, fileName);
  const existing = await fs.lstat(targetPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing?.isSymbolicLink()) {
    throw new VfsError(
      'VFS_SYMLINK_FORBIDDEN',
      `Cannot overwrite symbolic link at "${logicalLabel}".`,
    );
  }
  if (existing?.isDirectory()) {
    throw new VfsError(
      'VFS_IS_DIRECTORY',
      `Cannot overwrite directory "${logicalLabel}" with a file.`,
    );
  }

  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const tmpPath = path.join(parentRealDir, `${TEMP_FILE_PREFIX}${randomUUID()}`);
  const fh = await fs.open(
    tmpPath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow,
    mode,
  );
  try {
    await fh.writeFile(bytes);
    await fh.sync();
  } catch (error) {
    await fh.close().catch(() => undefined);
    await fs.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
  await fh.close();

  try {
    // Recheck target immediately before rename to guard against concurrent symlink placement.
    const preRename = await fs.lstat(targetPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (preRename?.isSymbolicLink()) {
      throw new VfsError(
        'VFS_SYMLINK_FORBIDDEN',
        `Cannot overwrite symbolic link at "${logicalLabel}".`,
      );
    }
    await fs.rename(tmpPath, targetPath);
    const afterStat = await fs.lstat(targetPath);
    return { physicalPath: targetPath, mtimeMs: afterStat.mtimeMs };
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}
