import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isVfsError, VirtualFileSystem, type AccessContext } from '@agentvfs/core';
import {
  createAgentWorkspaceVfs,
  LocalDirProvider,
  ScopedLocalDirProvider,
} from '@agentvfs/provider-fs';

describe('@agentvfs/provider-fs LocalDirProvider & ScopedLocalDirProvider', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentvfs-provider-fs-'));
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const aliceCtx: AccessContext = {
    workspaceId: 'ws-alpha',
    principal: { kind: 'user', id: 'alice-secret-id' },
    scopeId: 'project-1',
    rootSessionId: 'root-thread-100',
  };

  const bobCtx: AccessContext = {
    workspaceId: 'ws-alpha',
    principal: { kind: 'user', id: 'bob-secret-id' },
    scopeId: 'project-1',
    rootSessionId: 'root-thread-200',
  };

  it('merges multiple local directories into one tree and blocks symlink escape attempts', async () => {
    const dirA = path.join(tmpRoot, 'dir-a');
    const dirB = path.join(tmpRoot, 'dir-b');
    const outsideSecret = path.join(tmpRoot, 'outside-secret.txt');
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });
    await fs.writeFile(path.join(dirA, 'a.txt'), 'from dir A', 'utf8');
    await fs.writeFile(path.join(dirB, 'b.txt'), 'from dir B', 'utf8');
    await fs.writeFile(outsideSecret, 'TOP_SECRET', 'utf8');

    // Place both a file symlink and a directory symlink pointing outside the mount.
    await fs.symlink(outsideSecret, path.join(dirA, 'leak.txt'));
    await fs.symlink(tmpRoot, path.join(dirA, 'escape-dir'));

    const vfs = new VirtualFileSystem({
      mounts: [
        { id: 'a', prefix: 'alpha', provider: new LocalDirProvider({ id: 'dir-a', rootDir: dirA }) },
        { id: 'b', prefix: 'beta', provider: new LocalDirProvider({ id: 'dir-b', rootDir: dirB, readonly: true }) },
      ],
    });

    // Listing skips symlinks safely.
    const alphaList = await vfs.list(aliceCtx, 'alpha');
    expect(alphaList.entries.map((e) => e.logicalPath)).toEqual(['alpha/a.txt']);

    // Direct reads on symlinks are rejected without leaking host paths.
    try {
      await vfs.readText(aliceCtx, { filePath: 'alpha/leak.txt' });
      expect.fail('Expected symlink read to throw');
    } catch (error) {
      expect(isVfsError(error, 'VFS_SYMLINK_FORBIDDEN')).toBe(true);
      expect((error as Error).message).not.toContain(tmpRoot);
    }

    await expect(
      vfs.readText(aliceCtx, { filePath: 'alpha/escape-dir/outside-secret.txt' }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_SYMLINK_FORBIDDEN'));

    // CAS write works on writable mount and rejects stale etags.
    const firstRead = await vfs.readText(aliceCtx, { filePath: 'alpha/a.txt' });
    const updated = await vfs.writeText(aliceCtx, { filePath: 'alpha/a.txt' }, 'updated A', {
      expectedEtag: firstRead.meta.etag,
    });
    expect(updated.meta.etag).not.toBe(firstRead.meta.etag);

    await expect(
      vfs.writeText(aliceCtx, { filePath: 'alpha/a.txt' }, 'stale write', {
        expectedEtag: firstRead.meta.etag,
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_ETAG_CONFLICT'));
  });

  it('isolates actors, scopes, and root sessions via HMAC directories with quotas, cloneScope, and TTL GC', async () => {
    const { vfs, scratchProvider, privateProvider } = createAgentWorkspaceVfs({
      privateSalt: 'test-hmac-salt-value',
      scratch: {
        rootDir: path.join(tmpRoot, 'scratch'),
        quotas: { maxFiles: 2, maxTotalBytes: 1024, maxSingleFileBytes: 512 },
      },
      privateLayer: {
        rootDir: path.join(tmpRoot, 'private'),
        scopeBy: 'actor-scope',
      },
      sharedLayer: {
        rootDir: path.join(tmpRoot, 'shared'),
        writable: false,
        allowPromote: true,
      },
    });

    // Seed shared file directly on disk.
    await fs.mkdir(path.join(tmpRoot, 'shared'), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, 'shared', 'handbook.md'), 'Shared Handbook v1', 'utf8');

    // Alice writes private file & scratch file.
    const alicePriv = await vfs.writeText(aliceCtx, { filePath: 'notes.md' }, 'Alice private', {
      expectedEtag: null,
    });
    await vfs.writeText(aliceCtx, { filePath: '.session/step1.txt' }, 'scratch-1', {
      expectedEtag: null,
    });

    // Verify raw userId does NOT appear in physical directory names under private root.
    const physicalPrivateDirs = await fs.readdir(path.join(tmpRoot, 'private'));
    expect(physicalPrivateDirs.join(',')).not.toContain('alice-secret-id');

    // Bob cannot see Alice's private file or Alice's scratch file, but sees shared handbook.
    const bobRoot = await vfs.list(bobCtx);
    expect(bobRoot.entries.map((e) => e.logicalPath)).toEqual(['handbook.md']);
    expect(await vfs.stat(bobCtx, 'notes.md')).toBeNull();
    expect(await vfs.stat(bobCtx, '.session/step1.txt')).toBeNull();

    // Child sub-agent sharing Alice's rootSessionId seamlessly shares `.session/`.
    const childAgentCtx: AccessContext = {
      ...aliceCtx,
      principal: { kind: 'agent', id: 'child-analyst' },
      sessionId: 'child-thread-101',
      rootSessionId: 'root-thread-100',
    };
    const childScratchRead = await vfs.readText(childAgentCtx, { filePath: '.session/step1.txt' });
    expect(childScratchRead.content).toBe('scratch-1');

    // Quota enforcement on scratch (maxFiles = 2).
    await vfs.writeText(aliceCtx, { filePath: '.session/step2.txt' }, 'scratch-2', {
      expectedEtag: null,
    });
    await expect(
      vfs.writeText(aliceCtx, { filePath: '.session/step3.txt' }, 'scratch-3', {
        expectedEtag: null,
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_QUOTA_EXCEEDED'));

    // Cross-scope grant read-only works on ScopedLocalDirProvider too.
    const aliceProject2WithGrant: AccessContext = {
      ...aliceCtx,
      scopeId: 'project-2',
      grants: [alicePriv.meta.stableId],
    };
    const granted = await vfs.readText(aliceProject2WithGrant, { fileId: alicePriv.meta.stableId });
    expect(granted.content).toBe('Alice private');
    expect(granted.meta.readonly).toBe(true);

    // Clone scratch for conversation branching.
    const branchedCtx: AccessContext = { ...aliceCtx, rootSessionId: 'root-thread-100-fork' };
    const cloned = await scratchProvider!.cloneScope(aliceCtx, branchedCtx);
    expect(cloned.copiedFiles).toBe(2);
    expect((await vfs.readText(branchedCtx, { filePath: '.session/step1.txt' })).content).toBe(
      'scratch-1',
    );

    // Mark original session closed and GC with accelerated closed TTL.
    await scratchProvider!.markScopeClosed(aliceCtx, new Date(Date.now() - 48 * 3600_000).toISOString());
    const gcReport = await scratchProvider!.gcExpiredScopes({
      closedTtlMs: 24 * 3600_000,
      idleTtlMs: 7 * 24 * 3600_000,
    });
    expect(gcReport.removed).toBe(1);
    expect(await vfs.stat(aliceCtx, '.session/step1.txt')).toBeNull();
    // Forked branch stays intact.
    expect((await vfs.readText(branchedCtx, { filePath: '.session/step1.txt' })).content).toBe(
      'scratch-1',
    );
    expect(privateProvider.id).toBe('private');
  });
});
