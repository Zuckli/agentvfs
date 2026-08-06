import { describe, expect, it } from 'vitest';
import {
  composeAccessPolicies,
  DefaultAccessPolicy,
  isVfsError,
  MemoryProvider,
  normalizeLogicalPath,
  VirtualFileSystem,
  type AccessContext,
  type AccessPolicy,
} from '@agentvfs/core';

const aliceScopeA: AccessContext = {
  workspaceId: 'ws-1',
  principal: { kind: 'user', id: 'alice' },
  scopeId: 'scope-a',
  rootSessionId: 'sess-root-1',
};

describe('@agentvfs/core path normalization & confinement', () => {
  it('normalizes valid relative POSIX paths and rejects escapes', () => {
    expect(normalizeLogicalPath('docs/readme.md')).toBe('docs/readme.md');
    expect(normalizeLogicalPath('./docs/readme.md')).toBe('docs/readme.md');
    expect(normalizeLogicalPath('', { allowRoot: true })).toBe('');
    expect(normalizeLogicalPath('.', { allowRoot: true })).toBe('');
    expect(
      normalizeLogicalPath('/workspace/work/src/index.ts', {
        stripPrefixes: ['/workspace/work/'],
      }),
    ).toBe('src/index.ts');

    const badPaths = [
      '',
      '/',
      '/etc/passwd',
      '../secret.txt',
      'docs/../../secret.txt',
      'docs//file.txt',
      'docs\\file.txt',
      'C:\\Windows\\win.ini',
      'foo\0bar.txt',
      'foo\nbar.txt',
      'a'.repeat(256),
    ];
    for (const bad of badPaths) {
      expect(() => normalizeLogicalPath(bad)).toThrowError();
    }
  });
});

describe('@agentvfs/core mounts, overlay, hidden scratch, promote, and grants', () => {
  function buildTestVfs(writePolicy: 'edit-in-place-or-upper' | 'copy-on-write' | 'upper-only' = 'edit-in-place-or-upper') {
    const privateMem = new MemoryProvider({
      id: 'private-mem',
      namespaceKey: (ctx) => `${ctx.workspaceId}:${ctx.principal.id}:${ctx.scopeId ?? '_default'}`,
    });
    const sharedMem = new MemoryProvider({
      id: 'shared-mem',
      initialFiles: {
        'README.md': '# Shared README\nLine 2',
        'team/guide.md': 'Team guideline v1',
      },
    });
    const scratchMem = new MemoryProvider({
      id: 'scratch-mem',
      namespaceKey: (ctx) => `${ctx.workspaceId}:${ctx.rootSessionId ?? ctx.sessionId ?? 'default'}`,
    });
    const skillsMem = new MemoryProvider({
      id: 'skills-mem',
      readonly: true,
      initialFiles: {
        'research/SKILL.md': '# Research Skill',
      },
    });
    const kbMem = new MemoryProvider({
      id: 'kb-mem',
      readonly: true,
      initialFiles: {
        'faq.md': '# Knowledge Base FAQ',
      },
    });

    const vfs = new VirtualFileSystem({
      mounts: [
        {
          kind: 'overlay',
          id: 'workspace',
          prefix: '',
          writePolicy,
          layers: [
            { id: 'private', provider: privateMem, readonly: false, promoteTarget: true, scopeTag: 'private' },
            { id: 'shared', provider: sharedMem, readonly: true, promoteTarget: true, scopeTag: 'shared' },
          ],
        },
        {
          kind: 'direct',
          id: 'scratch',
          prefix: '.session',
          provider: scratchMem,
          readonly: false,
          hidden: true,
          promoteTarget: false,
          scopeTag: 'scratch',
        },
        {
          kind: 'direct',
          id: 'skills',
          prefix: 'skills',
          provider: skillsMem,
          readonly: true,
          scopeTag: 'skills',
        },
        {
          kind: 'direct',
          id: 'kb',
          prefix: 'sources/kb',
          provider: kbMem,
          readonly: true,
          scopeTag: 'kb',
        },
      ],
    });

    return { vfs, privateMem, sharedMem, scratchMem };
  }

  it('unifies multi-prefix mounts, synthesizes nested mount directories, and hides scratch from root LS/Glob/Grep', async () => {
    const { vfs } = buildTestVfs();
    await vfs.writeText(aliceScopeA, { filePath: '.session/notes.md' }, 'secret scratch note', {
      expectedEtag: null,
    });
    await vfs.writeText(aliceScopeA, { filePath: 'draft.md' }, 'private draft', {
      expectedEtag: null,
    });

    const root = await vfs.list(aliceScopeA);
    const rootNames = root.entries.map((e) => e.logicalPath);
    expect(rootNames).toContain('README.md');
    expect(rootNames).toContain('draft.md');
    expect(rootNames).toContain('team');
    expect(rootNames).toContain('skills');
    expect(rootNames).toContain('sources');
    expect(rootNames).not.toContain('.session');

    // Synthesized nested parent directory ("sources" -> "sources/kb").
    const sourcesDir = await vfs.list(aliceScopeA, 'sources');
    expect(sourcesDir.entries.map((e) => e.logicalPath)).toEqual(['sources/kb']);
    const kbDir = await vfs.list(aliceScopeA, 'sources/kb');
    expect(kbDir.entries.map((e) => e.logicalPath)).toEqual(['sources/kb/faq.md']);

    // Hidden mount is explicitly addressable.
    const scratchList = await vfs.list(aliceScopeA, '.session');
    expect(scratchList.entries.map((e) => e.logicalPath)).toEqual(['.session/notes.md']);

    // Default glob/grep skip hidden mounts; explicit .session path finds them.
    const rootGlob = await vfs.glob(aliceScopeA, '**/*.md');
    expect(rootGlob.matches.some((m) => m.logicalPath.startsWith('.session/'))).toBe(false);
    expect(rootGlob.matches.some((m) => m.logicalPath === 'sources/kb/faq.md')).toBe(true);

    const scratchGlob = await vfs.glob(aliceScopeA, '**/*.md', { path: '.session' });
    expect(scratchGlob.matches.map((m) => m.logicalPath)).toEqual(['.session/notes.md']);

    const rootGrep = await vfs.grep(aliceScopeA, 'secret scratch');
    expect(rootGrep.matches).toHaveLength(0);
    const scratchGrep = await vfs.grep(aliceScopeA, 'secret scratch', { path: '.session' });
    expect(scratchGrep.matches).toHaveLength(1);
  });

  it('enforces overlay shadowing, write policies (default vs copy-on-write), and CAS', async () => {
    const { vfs: defaultVfs } = buildTestVfs('edit-in-place-or-upper');
    const sharedReadme = await defaultVfs.readText(aliceScopeA, { filePath: 'README.md' });
    expect(sharedReadme.meta.layerId).toBe('shared');
    expect(sharedReadme.meta.readonly).toBe(true);

    // Default policy rejects direct write to readonly shared layer.
    await expect(
      defaultVfs.writeText(aliceScopeA, { filePath: 'README.md' }, 'tampered', {
        expectedEtag: sharedReadme.meta.etag,
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_READONLY'));

    // Copy-on-write policy writes an upper private override without touching shared.
    const { vfs: cowVfs, sharedMem } = buildTestVfs('copy-on-write');
    const lowerMeta = await cowVfs.readText(aliceScopeA, { filePath: 'README.md' });
    const written = await cowVfs.writeText(aliceScopeA, { filePath: 'README.md' }, '# Private Override', {
      expectedEtag: lowerMeta.meta.etag,
    });
    expect(written.meta.layerId).toBe('private');
    expect(written.meta.scopeTag).toBe('private');

    const afterRead = await cowVfs.readText(aliceScopeA, { filePath: 'README.md' });
    expect(afterRead.content).toBe('# Private Override');
    expect(afterRead.meta.layerId).toBe('private');

    // Underlying shared layer is intact.
    const rawShared = await sharedMem.read('README.md', aliceScopeA);
    expect(new TextDecoder().decode(rawShared.bytes)).toBe('# Shared README\nLine 2');
  });

  it('supports explicit Promote from hidden scratch into readonly-but-promotable shared layer with CAS source cleanup', async () => {
    const { vfs } = buildTestVfs();
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    await vfs.write(aliceScopeA, { filePath: '.session/chart.png' }, pngBytes, {
      expectedEtag: null,
    });

    // Cannot promote into hidden scratch mount.
    await expect(
      vfs.promote(aliceScopeA, {
        sourcePath: 'README.md',
        targetPath: '.session/copied.md',
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_INVALID_PATH'));

    const receipt = await vfs.promote(aliceScopeA, {
      sourcePath: '.session/chart.png',
      targetPath: 'reports/chart.png',
      targetLayerId: 'shared',
      deleteSource: true,
    });
    expect(receipt.created).toBe(true);
    expect(receipt.sourceDeleted).toBe(true);
    expect(receipt.target.layerId).toBe('shared');
    expect(receipt.target.mimeType).toBe('image/png');

    // Source deleted, target readable in shared layer.
    expect(await vfs.stat(aliceScopeA, '.session/chart.png')).toBeNull();
    const promoted = await vfs.read(aliceScopeA, { filePath: 'reports/chart.png' });
    expect(Buffer.from(promoted.bytes).equals(Buffer.from(pngBytes))).toBe(true);
  });

  it('enforces cross-scope read-only grants for same owner and denies writes or other principals', async () => {
    const { vfs } = buildTestVfs();
    const created = await vfs.writeText(aliceScopeA, { filePath: 'secret-plan.md' }, 'scope-a plan', {
      expectedEtag: null,
    });
    const fileId = created.meta.stableId;

    const aliceScopeBNoGrant: AccessContext = { ...aliceScopeA, scopeId: 'scope-b' };
    await expect(vfs.resolveById(aliceScopeBNoGrant, fileId)).rejects.toSatisfy((err: unknown) =>
      isVfsError(err, 'VFS_PERMISSION_DENIED'),
    );

    const aliceScopeBWithGrant: AccessContext = {
      ...aliceScopeA,
      scopeId: 'scope-b',
      grants: [fileId],
    };
    const grantedRead = await vfs.readText(aliceScopeBWithGrant, { fileId });
    expect(grantedRead.content).toBe('scope-a plan');
    expect(grantedRead.meta.readonly).toBe(true);

    // Granted cross-scope file is strictly read-only.
    await expect(
      vfs.writeText(aliceScopeBWithGrant, { fileId }, 'mutated', {
        expectedEtag: grantedRead.meta.etag,
      }),
    ).rejects.toSatisfy((err: unknown) => isVfsError(err, 'VFS_PERMISSION_DENIED'));

    // Another principal cannot use Alice's grant.
    const bobWithGrant: AccessContext = {
      ...aliceScopeBWithGrant,
      principal: { kind: 'user', id: 'bob' },
    };
    await expect(vfs.readText(bobWithGrant, { fileId })).rejects.toSatisfy((err: unknown) =>
      isVfsError(err, 'VFS_PERMISSION_DENIED'),
    );
  });

  it('supports composable monotonic AccessPolicy enforcement', async () => {
    const denySecrets: AccessPolicy = {
      check: (input) =>
        input.logicalPath.endsWith('.env')
          ? { allowed: false, reason: 'Reading or writing .env files is forbidden.' }
          : { allowed: true },
    };

    const mem = new MemoryProvider({
      id: 'm',
      initialFiles: { '.env': 'SECRET=1', 'app.ts': 'export const ok = true;' },
    });
    const vfs = new VirtualFileSystem({
      mounts: [{ id: 'root', prefix: '', provider: mem }],
      policy: composeAccessPolicies(new DefaultAccessPolicy(), denySecrets),
    });

    const list = await vfs.list(aliceScopeA);
    expect(list.entries.map((e) => e.logicalPath)).toEqual(['app.ts']);
    await expect(vfs.readText(aliceScopeA, { filePath: '.env' })).rejects.toSatisfy((err: unknown) =>
      isVfsError(err, 'VFS_PERMISSION_DENIED'),
    );
  });
});
