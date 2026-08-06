#!/usr/bin/env node
import { loadVfsFromConfigFile } from './config.js';
import { serveAgentVfsHttp, serveAgentVfsStdio } from './server.js';

function parseArgs(argv: string[]): {
  configPath?: string;
  transport: 'stdio' | 'http';
  host: string;
  port: number;
} {
  let configPath: string | undefined;
  let transport: 'stdio' | 'http' = 'stdio';
  let host = '127.0.0.1';
  let port = 3333;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if ((arg === '--config' || arg === '-c') && argv[i + 1]) {
      configPath = argv[i + 1];
      i += 1;
    } else if ((arg === '--transport' || arg === '-t') && argv[i + 1]) {
      const value = argv[i + 1];
      if (value !== 'stdio' && value !== 'http') {
        throw new Error(`Unsupported transport "${value}". Use "stdio" or "http".`);
      }
      transport = value;
      i += 1;
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[i + 1]!;
      i += 1;
    } else if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
      port = Number.parseInt(argv[i + 1]!, 10);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      process.stderr.write(
        'Usage: agentvfs-mcp --config <vfs.json> [--transport stdio|http] [--host 127.0.0.1] [--port 3333]\n',
      );
      process.exit(0);
    }
  }
  return { configPath, transport, host, port };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.configPath) {
    process.stderr.write('Error: --config <vfs.json> is required.\n');
    process.exit(1);
  }

  const { vfs, defaultContext } = await loadVfsFromConfigFile(args.configPath);
  if (args.transport === 'stdio') {
    await serveAgentVfsStdio({
      vfs,
      resolveContext: () => defaultContext,
    });
    return;
  }

  const handle = await serveAgentVfsHttp({
    vfs,
    host: args.host,
    port: args.port,
    authenticateRequest: () => defaultContext,
  });
  process.stderr.write(`AgentVFS MCP HTTP server listening on ${handle.url}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
