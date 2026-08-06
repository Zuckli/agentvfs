import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  createAgentWorkspaceVfs,
  SandboxViewManager,
  type AccessContext,
} from 'agentvfs';

const execFileAsync = promisify(execFile);

async function runNodeScript(
  cwd: string,
  script: string,
  env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['-e', script], {
      cwd,
      env: { ...process.env, ...env },
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

async function main() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agentvfs-ex2-'));
  try {
    const sharedDir = path.join(base, 'shared');
    await fs.mkdir(sharedDir, { recursive: true });
    await fs.writeFile(path.join(sharedDir, 'sales.csv'), 'region,revenue\nUS,120\nEU,95\nAPAC,140\n', 'utf8');

    const { vfs } = createAgentWorkspaceVfs({
      privateSalt: 'sandbox-example-salt',
      scratch: { rootDir: path.join(base, 'scratch') },
      privateLayer: { rootDir: path.join(base, 'private') },
      sharedLayer: { rootDir: sharedDir, writable: false, allowPromote: true },
    });

    const manager = new SandboxViewManager({
      vfs,
      viewsRoot: path.join(base, 'sandbox-views'),
    });

    const ctx: AccessContext = {
      workspaceId: 'analytics-ws',
      principal: { kind: 'user', id: 'analyst-1' },
      scopeId: 'q4',
      rootSessionId: 'session-900',
    };

    // --- Run 1: Failing script still preserves `.session/error.log` ---
    const view1 = await manager.prepareView(ctx, { mode: 'split-ro-work' });
    const run1 = await runNodeScript(
      view1.workDir,
      `const fs = require('fs');
       fs.writeFileSync('.session/debug.log', 'Parsed header, hit intentional bug on row 2');
       process.exit(1);`,
    );
    const commit1 = await manager.commitView(ctx, {
      viewId: view1.viewId,
      lease: view1.lease,
      paths: [],
      commandExitCode: run1.exitCode,
      retainOnFailure: true,
    });
    await manager.releaseView(ctx, view1.viewId, view1.lease);
    console.log('Run 1 (exit=1) scratch preserved:', commit1.scratch.written);

    // --- Run 2: Fixed script reads from sourceDir (RO), writes report into workDir (RW), commits via CAS ---
    const view2 = await manager.prepareView(ctx, { mode: 'split-ro-work' });
    const run2 = await runNodeScript(
      view2.workDir,
      `const fs = require('fs');
       const path = require('path');
       const rows = fs.readFileSync(path.join(process.env.AGENTVFS_SOURCE_DIR, 'sales.csv'), 'utf8')
         .trim().split('\\n').slice(1);
       const total = rows.reduce((sum, r) => sum + Number(r.split(',')[1]), 0);
       fs.mkdirSync('reports', { recursive: true });
       fs.writeFileSync('reports/q4-total.md', '# Q4 Revenue\\nTotal: ' + total + '\\n');
       fs.writeFileSync('.session/last-total.txt', String(total));`,
      { AGENTVFS_SOURCE_DIR: view2.sourceDir },
    );
    if (run2.exitCode !== 0) {
      throw new Error(`Run 2 failed: ${run2.stderr}`);
    }

    const diff = await manager.diffView(ctx, view2.viewId, view2.lease);
    console.log('Run 2 diff:', { formal: diff.formal, scratch: diff.scratch });

    const commit2 = await manager.commitView(ctx, {
      viewId: view2.viewId,
      lease: view2.lease,
      paths: ['reports/q4-total.md'],
      commandExitCode: run2.exitCode,
    });
    await manager.releaseView(ctx, view2.viewId, view2.lease);

    console.log('Run 2 committed formal files:', commit2.files);
    const saved = await vfs.readText(ctx, { filePath: 'reports/q4-total.md' });
    console.log('Verified VFS report content:\n' + saved.content);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
