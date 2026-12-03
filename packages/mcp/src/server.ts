import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  looksLikeUtf8Text,
  type AccessContext,
  type VirtualFileSystem,
} from '@agentvfs/core';
import {
  createVfsToolset,
  type ContextResolver,
  type CreateVfsToolsetOptions,
} from '@agentvfs/tools';

export interface CreateAgentVfsMcpServerOptions {
  vfs: VirtualFileSystem;
  resolveContext: ContextResolver;
  serverName?: string;
  serverVersion?: string;
  exposeResources?: boolean;
  toolsetOptions?: CreateVfsToolsetOptions;
}

/**
 * Create a thin MCP Server exposing AgentVFS tools (and optional read-only `vfs://` resources).
 * AccessContext is always resolved server-side and never accepted from MCP tool arguments.
 */
export function createAgentVfsMcpServer(options: CreateAgentVfsMcpServerOptions): Server {
  const exposeResources = options.exposeResources ?? true;
  const toolset = createVfsToolset(options.vfs, options.resolveContext, options.toolsetOptions);
  const toolsByName = new Map<string, (typeof toolset)[number]>(
    toolset.map((tool) => [tool.name, tool]),
  );

  const server = new Server(
    {
      name: options.serverName ?? 'agentvfs-mcp',
      version: options.serverVersion ?? '0.1.0',
    },
    {
      capabilities: {
        tools: {},
        ...(exposeResources ? { resources: {} } : {}),
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolset.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.jsonSchema as { type: 'object'; [key: string]: unknown },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = toolsByName.get(request.params.name);
    if (!tool) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              error: { code: 'VFS_UNKNOWN_TOOL', message: `Unknown tool "${request.params.name}".` },
            }),
          },
        ],
      };
    }

    const result = await tool.execute(request.params.arguments ?? {});
    const isError = result.ok === false;
    return {
      isError,
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  });

  if (exposeResources) {
    server.setRequestHandler(ListResourcesRequestSchema, async () => {
      const ctx = await options.resolveContext();
      const files = await options.vfs.walkFiles(ctx, '', { includeHidden: false, maxFiles: 500 });
      return {
        resources: files.map((file) => ({
          uri: `vfs:///${file.logicalPath}`,
          name: file.logicalPath,
          mimeType: file.mimeType ?? 'application/octet-stream',
          description: `mount=${file.mountId}${file.layerId ? ` layer=${file.layerId}` : ''}`,
        })),
      };
    });

    server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const uri = request.params.uri;
      if (!uri.startsWith('vfs:///')) {
        throw new Error(`Unsupported resource URI "${uri}". Expected "vfs:///...".`);
      }
      const logicalPath = decodeURIComponent(uri.slice('vfs:///'.length));
      const ctx = await options.resolveContext();
      const { bytes, meta } = await options.vfs.read(ctx, { filePath: logicalPath });
      if (looksLikeUtf8Text(bytes)) {
        return {
          contents: [
            {
              uri,
              mimeType: meta.mimeType ?? 'text/plain',
              text: new TextDecoder('utf-8').decode(bytes),
            },
          ],
        };
      }
      return {
        contents: [
          {
            uri,
            mimeType: meta.mimeType ?? 'application/octet-stream',
            blob: Buffer.from(bytes).toString('base64'),
          },
        ],
      };
    });
  }

  return server;
}

export async function serveAgentVfsStdio(
  options: CreateAgentVfsMcpServerOptions,
): Promise<{ server: Server; transport: StdioServerTransport }> {
  const server = createAgentVfsMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return { server, transport };
}

export interface ServeAgentVfsHttpOptions {
  vfs: VirtualFileSystem;
  /** Resolve trusted server-side AccessContext from each incoming HTTP request. */
  authenticateRequest: (req: http.IncomingMessage) => AccessContext | Promise<AccessContext>;
  host?: string;
  port?: number;
  path?: string;
  serverName?: string;
  serverVersion?: string;
  exposeResources?: boolean;
  toolsetOptions?: CreateVfsToolsetOptions;
}

export interface AgentVfsHttpHandle {
  server: http.Server;
  url: string;
  close: () => Promise<void>;
}

/**
 * Start a stateless Streamable HTTP MCP server backed by Node's built-in `http.Server`.
 * Each request authenticates independently via `authenticateRequest` to preserve tenant isolation.
 */
export async function serveAgentVfsHttp(
  options: ServeAgentVfsHttpOptions,
): Promise<AgentVfsHttpHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 3333;
  const endpointPath = options.path ?? '/mcp';

  const httpServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', `http://${host}:${port}`);
    if (reqUrl.pathname !== endpointPath) {
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: 'NOT_FOUND' }));
      return;
    }

    let ctx: AccessContext;
    try {
      ctx = await options.authenticateRequest(req);
    } catch (error) {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          error: 'UNAUTHORIZED',
          message: error instanceof Error ? error.message : 'Authentication failed.',
        }),
      );
      return;
    }

    const mcpServer = createAgentVfsMcpServer({
      vfs: options.vfs,
      resolveContext: () => ctx,
      serverName: options.serverName,
      serverVersion: options.serverVersion,
      exposeResources: options.exposeResources,
      toolsetOptions: options.toolsetOptions,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            error: 'INTERNAL_ERROR',
            message: error instanceof Error ? error.message : 'MCP transport failure.',
          }),
        );
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}${endpointPath}`;

  return {
    server: httpServer,
    url,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
