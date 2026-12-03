import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isVfsError, type AccessContext } from '@agentvfs/core';
import { createAgentWorkspaceVfs } from '@agentvfs/provider-fs';
import { FileLeaseStore, SandboxViewManager } from '@agentvfs/sandbox';

describe('@agentvfs/sandbox SandboxViewManager lifecycle & security invariants', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentvfs-sandbox-'));
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const ctx: AccessContext = {
    workspaceId: 'ws-sandbox',
    principal: { kind: 'user', id: 'dev-1' },
    scopeId: 'main',
    rootSessionId: 'thread-1',
  };

  async function setup() {
    const bundle = createAgentWorkspaceVfs({
      privateSalt: 'sandbox-test-salt',
      scratch: { rootDir: path.join(tmpRoot, 'scratch') },
      privateLayer: { rootDir: path.join(tmpRoot, 'private'), scopeBy: 'actor-scope' },
      sharedLayer: { rootDir: path.join(tmpRoot, 'shared'), writable: false, allowPromote: true },
    });

    await fs.mkdir(path.join(tmpRoot, 'shared'), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, 'shared', 'config.json'), '{"env":"prod"}', 'utf8');
    await bundle.vfs.writeText(ctx, { filePath: 'data/input.csv' }, 'a,b\n1,2\n', {
      expectedEtag: null,
    });
    await bundle.vfs.writeText(ctx, { filePath: '.session/prev.txt' }, 'previous scratch', {
      expectedEtag: null,
    });

    const viewsRoot = path.join(tmpRoot, 'views');
    const manager = new SandboxViewManager({
      vfs: bundle.vfs,
      viewsRoot,
    });

    return { ...bundle, viewsRoot, manager };
  }

  it('materializes split-ro-work view, enforces active lease VFS_VIEW_BUSY, diffs, commits atomically, and releases', async () => {
    const { vfs, manager } = await setup();

    const view = await manager.prepareView(ctx, { mode: 'split-ro-work' });
    expect(view.mode).toBe('split-ro-work');
    expect(await fs.readFile(path.join(view.sourceDir, 'config.json'), 'utf8')).toBe('{"env":"prod"}');
    expect(await fs.readFile(path.join(view.workDir, 'data/input.csv'), 'utf8')).toBe('a,b\n1,2\n');
    expect(await fs.readFile(path.join(view.workDir, '.session/prev.txt'), 'utf8')).toBe(
      'previous scratch',
    );

    // Concurrent prepare for same authorized view fails with VFS_VIEW_BUSY.
    await expect(manager.prepareView(ctx, { mode: 'split-ro-work' })).rejects.toSatisfy(
      (err: unknown) => isVfsError(err, 'VFS_VIEW_BUSY'),
    );

    // Simulate sandbox command creating outputs in workDir and `.session/`.
    await fs.writeFile(path.join(view.workDir, 'data/input.csv'), 'a,b\n1,2\n3,4\n', 'utf8');
    await fs.writeFile(path.join(view.workDir, 'data/summary.md'), '# Summary\nRows: 2', 'utf8');
    await fs.writeFile(path.join(view.workDir, '.session/run.log'), 'exit=0 ok', 'utf8');
    await fs.unlink(path.join(view.workDir, '.session/prev.txt'));

    const diff = await manager.diffView(ctx, view.viewId, view.lease);
    expect(diff.formal.modified).toEqual(['data/input.csv']);
    expect(diff.formal.created).toEqual(['data/summary.md']);
    expect(diff.scratch.created).toEqual(['.session/run.log']);
    expect(diff.scratch.deleted).toEqual(['.session/prev.txt']);

    const receipt = await manager.commitView(ctx, {
      viewId: view.viewId,
      lease: view.lease,
      paths: ['data/input.csv', 'data/summary.md'],
      commandExitCode: 0,
    });
    expect(receipt.files).toHaveLength(2);
    expect(receipt.files.map((f) => [f.logicalPath, f.writeState])).toEqual([
      ['data/input.csv', 'updated'],
      ['data/summary.md', 'created'],
    ]);
    expect(receipt.scratch.written).toEqual(['.session/run.log']);
    expect(receipt.scratch.deleted).toEqual(['.session/prev.txt']);

    // Verify committed files & scratch in VFS.
    expect((await vfs.readText(ctx, { filePath: 'data/summary.md' })).content).toBe('# Summary\nRows: 2');
    expect((await vfs.readText(ctx, { filePath: '.session/run.log' })).content).toBe('exit=0 ok');
    expect(await vfs.stat(ctx, '.session/prev.txt')).toBeNull();

    // Release lease is idempotent.
    expect((await manager.releaseView(ctx, view.viewId, view.lease)).released).toBe(true);
    expect((await manager.releaseView(ctx, view.viewId, view.lease)).released).toBe(true);
  });

  it('retains .session/ scratch delta on non-zero command exit while blocking formal commits', async () => {
    const { vfs, manager } = await setup();
    const view = await manager.prepareView(ctx);

    await fs.writeFile(path.join(view.workDir, '.session/traceback.log'), 'ZeroDivisionError', 'utf8');
    await fs.writeFile(path.join(view.workDir, 'bad-output.txt'), 'corrupt partial result', 'utf8');

    // Syncing scratch on exitCode=1 with empty formal paths succeeds and preserves logs.
    const failureReceipt = await manager.commitView(ctx, {
      viewId: view.viewId,
      lease: view.lease,
      paths: [],
      commandExitCode: 1,
      retainOnFailure: true,
    });
    expect(failureReceipt.scratch.written).toEqual(['.session/traceback.log']);
    expect((await vfs.readText(ctx, { filePath: '.session/traceback.log' })).content).toBe(
      'ZeroDivisionError',
    );

    // Attempting to commit formal files after non-zero exit is rejected.
    await expect(
      manager.commitView(ctx, {
        viewId: view.viewId,
        lease: view.lease,
        paths: ['bad-output.txt'],
        commandExitCode: 1,
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_PERMISSION_DENIED'));
    expect(await vfs.stat(ctx, 'bad-output.txt')).toBeNull();
  });

  it('enforces all-or-nothing CAS pre-validation and rejects symlinks, hardlinks, readonly layers, and scratch paths in formal commit', async () => {
    const { vfs, manager } = await setup();
    const view = await manager.prepareView(ctx);

    // 1. Rejects `.session/` in formal commit paths.
    await expect(
      manager.commitView(ctx, {
        viewId: view.viewId,
        lease: view.lease,
        paths: ['.session/prev.txt'],
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_INVALID_PATH'));

    // 2. Rejects readonly shared layer file commit.
    await fs.writeFile(path.join(view.workDir, 'config.json'), '{"env":"hacked"}', 'utf8');
    await expect(
      manager.commitView(ctx, {
        viewId: view.viewId,
        lease: view.lease,
        paths: ['config.json'],
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_READONLY'));

    // 3. Rejects symlink and hardlink tricks in workDir.
    const outside = path.join(tmpRoot, 'host-secret.txt');
    await fs.writeFile(outside, 'secret', 'utf8');
    await fs.symlink(outside, path.join(view.workDir, 'symlink.txt'));
    await expect(
      manager.commitView(ctx, {
        viewId: view.viewId,
        lease: view.lease,
        paths: ['symlink.txt'],
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_SYMLINK_FORBIDDEN'));

    await fs.link(outside, path.join(view.workDir, 'hardlink.txt'));
    await expect(
      manager.commitView(ctx, {
        viewId: view.viewId,
        lease: view.lease,
        paths: ['hardlink.txt'],
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_HARDLINK_FORBIDDEN'));

    // 4. All-or-nothing CAS: modify data/input.csv concurrently outside sandbox;
    // committing ['brand-new.txt', 'data/input.csv'] must NOT write 'brand-new.txt'!
    const freshInput = await vfs.readText(ctx, { filePath: 'data/input.csv' });
    await vfs.writeText(ctx, { filePath: 'data/input.csv' }, 'concurrently updated outside', {
      expectedEtag: freshInput.meta.etag,
    });
    await fs.writeFile(path.join(view.workDir, 'brand-new.txt'), 'should not commit', 'utf8');
    await fs.writeFile(path.join(view.workDir, 'data/input.csv'), 'sandbox stale edit', 'utf8');

    await expect(
      manager.commitView(ctx, {
        viewId: view.viewId,
        lease: view.lease,
        paths: ['brand-new.txt', 'data/input.csv'],
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_ETAG_CONFLICT'));

    // Verify all-or-nothing: brand-new.txt was NEVER written.
    expect(await vfs.stat(ctx, 'brand-new.txt')).toBeNull();
  });

  it('reuses generation inode after clean release, rotates generation after expiry, and recovers/GCs via FileLeaseStore', async () => {
    const { vfs, viewsRoot } = await setup();
    const storeDir = path.join(viewsRoot, '.leases');
    const manager1 = new SandboxViewManager({
      vfs,
      viewsRoot,
      leaseStore: new FileLeaseStore(storeDir),
    });

    const first = await manager1.prepareView(ctx, { leaseTtlMs: 60_000 });
    const firstStat = await fs.stat(first.viewRoot);
    await manager1.releaseView(ctx, first.viewId, first.lease);

    // Re-preparing after clean release reuses generation & directory inode (warm Pod safe).
    const second = await manager1.prepareView(ctx, { leaseTtlMs: 60_000 });
    expect(second.viewId).toBe(first.viewId);
    expect(second.generation).toBe(first.generation);
    expect((await fs.stat(second.viewRoot)).ino).toBe(firstStat.ino);

    // Simulate process restart with new manager reading the same FileLeaseStore.
    const manager2 = new SandboxViewManager({
      vfs,
      viewsRoot,
      leaseStore: new FileLeaseStore(storeDir),
    });
    // Still sees active lease -> VFS_VIEW_BUSY.
    await expect(manager2.prepareView(ctx)).rejects.toSatisfy((err: unknown) =>
      isVfsError(err, 'VFS_VIEW_BUSY'),
    );

    // Release and prepare a very short-lived lease that expires abnormally without release.
    await manager2.releaseView(ctx, second.viewId, second.lease);
    const shortLived = await manager2.prepareView(ctx, { leaseTtlMs: 10 });
    await new Promise((r) => setTimeout(r, 30));

    // After abnormal expiry, generation MUST rotate to isolate late writes.
    const rotated = await manager2.prepareView(ctx, { leaseTtlMs: 60_000 });
    expect(rotated.viewId).toBe(shortLived.viewId);
    expect(rotated.generation).not.toBe(shortLived.generation);

    // Create an orphan view directory and run GC.
    const orphanId = 'a'.repeat(64);
    const orphanPath = path.join(viewsRoot, orphanId);
    await fs.mkdir(orphanPath, { recursive: true });
    const oldTime = new Date(Date.now() - 48 * 3600_000);
    await fs.utimes(orphanPath, oldTime, oldTime);

    const gc = await manager2.gcViews({
      expiredGraceMs: 0,
      orphanGraceMs: 24 * 3600_000,
    });
    expect(gc.removedOrphans).toBe(1);
    await expect(fs.stat(orphanPath)).rejects.toThrow();
  });

  it('protects concurrently modified scratch files from deletion, enforces live ACL revocation, and rejects ambiguous fileIds', async () => {
    const { vfs, manager } = await setup();

    // 1. Concurrent scratch delete protection.
    const view = await manager.prepareView(ctx);
    await fs.unlink(path.join(view.workDir, '.session/prev.txt'));
    // Another concurrent agent updates `.session/prev.txt` outside the sandbox.
    await vfs.writeText(ctx, { filePath: '.session/prev.txt' }, 'concurrently updated scratch');

    const receipt = await manager.commitView(ctx, {
      viewId: view.viewId,
      lease: view.lease,
      paths: [],
      commandExitCode: 0,
    });
    expect(receipt.scratch.skippedConcurrentDeletes).toEqual(['.session/prev.txt']);
    expect((await vfs.readText(ctx, { filePath: '.session/prev.txt' })).content).toBe(
      'concurrently updated scratch',
    );
    await manager.releaseView(ctx, view.viewId, view.lease);

    // 2. Live ACL revocation during commitView (grant revoked after prepareView).
    const otherScopeCtx: AccessContext = { ...ctx, scopeId: 'scope-secret' };
    const secretFile = await vfs.writeText(otherScopeCtx, { filePath: 'secret.md' }, 'secret', {
      expectedEtag: null,
    });
    const grantedCtx: AccessContext = { ...ctx, grants: [secretFile.meta.stableId] };
    const grantedView = await manager.prepareView(grantedCtx, {
      fileIds: [secretFile.meta.stableId],
    });

    // Revoke grant before commit -> identity hash mismatch / permission denied blocks commit.
    const revokedCtx: AccessContext = { ...ctx, grants: [] };
    await expect(
      manager.commitView(revokedCtx, {
        viewId: grantedView.viewId,
        lease: grantedView.lease,
        paths: [],
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_PERMISSION_DENIED'));
    await manager.releaseView(grantedCtx, grantedView.viewId, grantedView.lease);

    // 3. Explicit fileIds colliding on the same logical path across layers -> VFS_PATH_AMBIGUOUS.
    const sharedConfig = await vfs.stat(ctx, 'config.json');
    const privShadow = await vfs.writeText(
      ctx,
      { filePath: 'shadow.txt' },
      'private copy',
      { expectedEtag: null },
    );
    const sharedCopy = await vfs.promote(ctx, {
      sourcePath: 'shadow.txt',
      targetPath: 'shadow.txt',
      targetLayerId: 'shared',
    });
    expect(sharedConfig).not.toBeNull();
    await expect(
      manager.prepareView(ctx, {
        fileIds: [privShadow.meta.stableId, sharedCopy.target.stableId],
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_PATH_AMBIGUOUS'));
  });
});
