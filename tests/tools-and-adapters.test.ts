import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccessContext } from '@agentvfs/core';
import { createAgentWorkspaceVfs } from '@agentvfs/provider-fs';
import {
  createVfsToolset,
  dispatchToolCall,
  toMastraTools,
  toOpenAiToolDefinitions,
  toPiTools,
  toVercelAiTools,
} from '@agentvfs/tools';

describe('@agentvfs/tools toolset and framework adapters', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentvfs-tools-'));
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const ctx: AccessContext = {
    workspaceId: 'ws-tools',
    principal: { kind: 'user', id: 'user-1' },
    scopeId: 'default',
    rootSessionId: 'sess-1',
  };

  async function setupTools() {
    const bundle = createAgentWorkspaceVfs({
      privateSalt: 'tools-test-salt',
      scratch: { rootDir: path.join(tmpRoot, 'scratch') },
      privateLayer: { rootDir: path.join(tmpRoot, 'private') },
      sharedLayer: { rootDir: path.join(tmpRoot, 'shared'), writable: false, allowPromote: true },
    });
    const toolset = createVfsToolset(bundle.vfs, () => ctx);
    const byName = new Map(toolset.map((t) => [t.name, t]));
    return { ...bundle, toolset, byName };
  }

  it('executes full LS, Read, Write, Edit, MultiEdit, Glob, Grep, and Promote workflow', async () => {
    const { vfs, byName } = await setupTools();

    // Write a new file with etag: null.
    const writeRes = await byName.get('Write')!.execute({
      file_path: 'docs/plan.md',
      content: 'Line 1\nLine 2: alpha\nLine 3: beta\nLine 4',
      etag: null,
    });
    expect(writeRes.ok).toBe(true);
    expect(writeRes.created).toBe(true);
    const etag1 = writeRes.etag as string;
    const fileId = writeRes.fileId as string;

    // Read with pagination & conditional if_version.
    const page1 = await byName.get('Read')!.execute({
      file_path: 'docs/plan.md',
      offset: 1,
      limit: 2,
    });
    expect(page1.ok).toBe(true);
    expect(page1.content).toBe('Line 1\nLine 2: alpha');
    expect(page1.truncated).toBe(true);
    expect(page1.nextOffset).toBe(3);

    const unchanged = await byName.get('Read')!.execute({
      file_id: fileId,
      if_version: etag1,
    });
    expect(unchanged.kind).toBe('unchanged');

    // Edit & MultiEdit with CAS.
    const editRes = await byName.get('Edit')!.execute({
      file_path: 'docs/plan.md',
      etag: etag1,
      old_string: 'alpha',
      new_string: 'ALPHA',
    });
    expect(editRes.ok).toBe(true);
    const etag2 = editRes.etag as string;

    const multiRes = await byName.get('MultiEdit')!.execute({
      file_path: 'docs/plan.md',
      etag: etag2,
      edits: [
        { old_string: 'ALPHA', new_string: 'GAMMA' },
        { old_string: 'beta', new_string: 'DELTA' },
      ],
    });
    expect(multiRes.ok).toBe(true);
    expect(multiRes.appliedEdits).toBe(2);

    // Grep & Glob.
    const grepRes = await byName.get('Grep')!.execute({ pattern: 'GAMMA|DELTA' });
    expect(grepRes.ok).toBe(true);
    expect((grepRes.matches as unknown[]).length).toBe(2);

    const globRes = await byName.get('Glob')!.execute({ pattern: '**/*.md' });
    expect(globRes.ok).toBe(true);
    expect((globRes.matches as Array<{ logicalPath: string }>).map((m) => m.logicalPath)).toEqual([
      'docs/plan.md',
    ]);

    // Promote binary PNG from `.session/` into shared layer with delete_source.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    await vfs.write(ctx, { filePath: '.session/diagram.png' }, png, { expectedEtag: null });

    const imgRead = await byName.get('Read')!.execute({ file_path: '.session/diagram.png' });
    expect(imgRead.ok).toBe(true);
    expect(imgRead.kind).toBe('image');

    const promoteRes = await byName.get('Promote')!.execute({
      source_path: '.session/diagram.png',
      target_path: 'assets/diagram.png',
      target_layer_id: 'shared',
      delete_source: true,
    });
    expect(promoteRes.ok).toBe(true);
    expect(promoteRes.sourceDeleted).toBe(true);
    expect((promoteRes.target as { layerId: string }).layerId).toBe('shared');

    // Invalid path returns structured self-recovery error without leaking host tmpRoot.
    const errRes = await byName.get('Read')!.execute({ file_path: '../etc/passwd' });
    expect(errRes.ok).toBe(false);
    const errObj = errRes.error as { code: string; message: string; hint?: string };
    expect(errObj.code).toBe('VFS_INVALID_PATH');
    expect(errObj.message).not.toContain(tmpRoot);
    expect(errObj.hint).toBeTruthy();
  });

  it('supports read-only role subsetting and all 4 framework adapters', async () => {
    const { vfs, toolset } = await setupTools();
    const readOnlySet = createVfsToolset(vfs, () => ctx, {
      includeTools: ['LS', 'Read', 'Glob', 'Grep'],
    });
    expect(readOnlySet.map((t) => t.name)).toEqual(['LS', 'Read', 'Glob', 'Grep']);

    const vercel = toVercelAiTools(toolset);
    expect(Object.keys(vercel)).toHaveLength(8);
    expect((await vercel.LS!.execute({})).ok).toBe(true);

    const mastra = toMastraTools(toolset);
    const mastraWrite = mastra.find((t) => t.id === 'Write')!;
    const mastraRes = await mastraWrite.execute({
      context: { file_path: 'via-mastra.txt', content: 'hello mastra', etag: null },
    });
    expect(mastraRes.ok).toBe(true);

    const pi = toPiTools(toolset);
    const piRead = pi.find((t) => t.name === 'Read')!;
    const piRes = await piRead.execute('call-1', { file_path: 'via-mastra.txt' });
    expect(piRes.details.content).toBe('hello mastra');
    expect(piRes.content[0]?.type).toBe('text');

    const openAiDefs = toOpenAiToolDefinitions(toolset);
    expect(openAiDefs).toHaveLength(8);
    expect(openAiDefs[0]?.type).toBe('function');

    const dispatched = await dispatchToolCall(
      toolset,
      'Read',
      JSON.stringify({ file_path: 'via-mastra.txt' }),
    );
    expect(dispatched.content).toBe('hello mastra');
  });
});
