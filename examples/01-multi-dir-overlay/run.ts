import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createAgentWorkspaceVfs,
  createVfsToolset,
  LocalDirProvider,
  type AccessContext,
} from 'agentvfs';

async function main() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agentvfs-ex1-'));
  try {
    // Prepare separate physical directories representing heterogeneous local mounts.
    const sharedDir = path.join(base, 'team-shared');
    const skillsDir = path.join(base, 'readonly-skills');
    await fs.mkdir(sharedDir, { recursive: true });
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.writeFile(path.join(sharedDir, 'handbook.md'), '# Engineering Handbook\nUse CAS writes.', 'utf8');
    await fs.writeFile(path.join(skillsDir, 'sql-audit.md'), '# SQL Audit Skill\nCheck indexes first.', 'utf8');

    // Assemble a single unified VFS tree with isolation + overlay + hidden scratch.
    const { vfs } = createAgentWorkspaceVfs({
      privateSalt: 'example-hmac-salt',
      scratch: { rootDir: path.join(base, 'scratch') },
      privateLayer: { rootDir: path.join(base, 'private'), scopeBy: 'actor-scope' },
      sharedLayer: { rootDir: sharedDir, writable: false, allowPromote: true },
      extraMounts: [
        {
          id: 'skills',
          prefix: 'skills',
          provider: new LocalDirProvider({ id: 'skills', rootDir: skillsDir, readonly: true }),
          readonly: true,
        },
      ],
    });

    const alice: AccessContext = {
      workspaceId: 'acme-ws',
      principal: { kind: 'user', id: 'alice' },
      scopeId: 'q4-launch',
      rootSessionId: 'thread-42',
    };
    const aliceChildAgent: AccessContext = {
      ...alice,
      principal: { kind: 'agent', id: 'research-subagent' },
      sessionId: 'child-thread-99',
      rootSessionId: 'thread-42',
    };
    const bob: AccessContext = {
      workspaceId: 'acme-ws',
      principal: { kind: 'user', id: 'bob' },
      scopeId: 'q4-launch',
      rootSessionId: 'thread-88',
    };

    const aliceTools = new Map(createVfsToolset(vfs, () => alice).map((t) => [t.name, t]));

    // 1. Alice writes a hidden scratch draft & a private draft.
    await aliceTools.get('Write')!.execute({
      file_path: '.session/raw-notes.md',
      content: 'Intermediate agent reasoning scratch...',
      etag: null,
    });
    await aliceTools.get('Write')!.execute({
      file_path: 'proposal.md',
      content: '# Q4 Launch Proposal (Alice Private Draft)',
      etag: null,
    });

    // 2. Root LS shows unified view (private + shared + skills) while keeping `.session/` hidden.
    const aliceRoot = await aliceTools.get('LS')!.execute({});
    console.log('Alice root entries:', (aliceRoot.entries as Array<{ logicalPath: string }>).map((e) => e.logicalPath));

    // 3. Child sub-agent shares Alice's `.session/` via rootSessionId.
    const childScratch = await vfs.readText(aliceChildAgent, { filePath: '.session/raw-notes.md' });
    console.log('Child agent sees parent .session/:', childScratch.content);

    // 4. Bob is completely isolated from Alice's private and scratch layers.
    const bobRoot = await vfs.list(bob);
    console.log('Bob root entries:', bobRoot.entries.map((e) => e.logicalPath));

    // 5. Alice explicitly promotes her scratch artifact into the protected shared layer.
    const promoted = await aliceTools.get('Promote')!.execute({
      source_path: '.session/raw-notes.md',
      target_path: 'published/q4-summary.md',
      target_layer_id: 'shared',
      delete_source: true,
    });
    console.log('Promote receipt ok:', promoted.ok, '-> layer:', (promoted.target as { layerId: string }).layerId);

    // 6. Now Bob immediately sees the promoted shared document.
    const bobAfter = await vfs.list(bob, 'published');
    console.log('Bob published/ entries:', bobAfter.entries.map((e) => e.logicalPath));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
