# Running AgentVFS as an MCP Server

This example shows how to expose a unified multi-directory AgentVFS mount table over MCP (`stdio` or `Streamable HTTP`) so non-TypeScript harnesses (Python / LangGraph / Claude Code / Cursor) can use the exact same VFS semantics.

## 1. Build the monorepo

```bash
npm install
npm run build
```

## 2. Run over `stdio`

```bash
node packages/mcp/dist/cli.js --config examples/04-mcp-server/vfs.example.json --transport stdio
```

## 3. Run over `Streamable HTTP`

```bash
node packages/mcp/dist/cli.js --config examples/04-mcp-server/vfs.example.json --transport http --port 3333
```

## 4. Connect from Claude Code / Cursor MCP config

```json
{
  "mcpServers": {
    "agentvfs": {
      "command": "node",
      "args": [
        "/absolute/path/to/agentvfs/packages/mcp/dist/cli.js",
        "--config",
        "/absolute/path/to/agentvfs/examples/04-mcp-server/vfs.example.json",
        "--transport",
        "stdio"
      ]
    }
  }
}
```
