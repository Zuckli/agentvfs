import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AccessContext } from '@agentvfs/core';
import { createAgentWorkspaceVfs } from '@agentvfs/provider-fs';
import {
  createAgentVfsMcpServer,
  loadVfsFromConfigFile,
  serveAgentVfsHttp,
} from '@agentvfs/mcp';

describe('@agentvfs/mcp server, config loader, and Streamable HTTP', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentvfs-mcp-'));
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const ctx: AccessContext = {
    workspaceId: 'ws-mcp',
    principal: { kind: 'user', id: 'mcp-user' },
    scopeId: 'default',
    rootSessionId: 'mcp-session',
  };

  it('exposes all 8 VFS tools and vfs:/// resources over MCP Client/Server transport', async () => {
    const bundle = createAgentWorkspaceVfs({
      privateSalt: 'mcp-test-salt',
      scratch: { rootDir: path.join(tmpRoot, 'scratch') },
      privateLayer: { rootDir: path.join(tmpRoot, 'private') },
      sharedLayer: { rootDir: path.join(tmpRoot, 'shared'), writable: false, allowPromote: true },
    });
    await fs.mkdir(path.join(tmpRoot, 'shared'), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, 'shared', 'welcome.md'), '# Welcome from shared', 'utf8');

    const server = createAgentVfsMcpServer({
      vfs: bundle.vfs,
      resolveContext: () => ctx,
    });
    const client = new Client({ name: 'test-client', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        'Edit',
        'Glob',
        'Grep',
        'LS',
        'MultiEdit',
        'Promote',
        'Read',
        'Write',
      ]);

      const writeCall = await client.callTool({
        name: 'Write',
        arguments: { file_path: 'note.md', content: 'written via MCP', etag: null },
      });
      expect(writeCall.isError).toBe(false);

      const { resources } = await client.listResources();
      expect(resources.map((r) => r.uri).sort()).toEqual([
        'vfs:///note.md',
        'vfs:///welcome.md',
      ]);

      const readRes = await client.readResource({ uri: 'vfs:///note.md' });
      const firstContent = readRes.contents[0] as { text?: string };
      expect(firstContent.text).toBe('written via MCP');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('loads multi-directory VFS topology from JSON config file and enforces HTTP auth', async () => {
    const dirA = path.join(tmpRoot, 'docs');
    const dirB = path.join(tmpRoot, 'shared');
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });
    await fs.writeFile(path.join(dirA, 'arch.md'), '# Architecture', 'utf8');

    const configPath = path.join(tmpRoot, 'vfs.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({
        privateSalt: 'config-salt',
        context: {
          workspaceId: 'ws-cfg',
          principalId: 'cfg-user',
          principalKind: 'user',
        },
        mounts: [
          {
            kind: 'overlay',
            id: 'workspace',
            prefix: '',
            layers: [
              { id: 'private', rootDir: './private', scopeBy: 'actor-scope' },
              { id: 'shared', rootDir: './shared', readonly: true, promoteTarget: true },
            ],
          },
          {
            kind: 'direct',
            id: 'docs',
            prefix: 'docs',
            rootDir: './docs',
            readonly: true,
          },
        ],
      }),
      'utf8',
    );

    const { vfs, defaultContext } = await loadVfsFromConfigFile(configPath);
    const read = await vfs.readText(defaultContext, { filePath: 'docs/arch.md' });
    expect(read.content).toBe('# Architecture');

    // Streamable HTTP rejects unauthenticated requests with 401.
    const httpHandle = await serveAgentVfsHttp({
      vfs,
      port: 0,
      authenticateRequest: (req) => {
        if (req.headers['x-api-key'] !== 'valid-token') {
          throw new Error('Missing token');
        }
        return defaultContext;
      },
    });

    try {
      const unauth = await fetch(httpHandle.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(unauth.status).toBe(401);
    } finally {
      await httpHandle.close();
    }
  });
});
