# Contributing to AgentVFS

Thank you for your interest in contributing to **AgentVFS**!

## Development Setup

Requirements:
- Node.js `>= 22.0.0`
- npm `>= 10`

```bash
git clone https://github.com/Zuckli/agentvfs.git
cd agentvfs
npm install
npm run verify
```

## Repository Layout

- `packages/core` — Zero-dependency VFS kernel (`Mount Table`, `Overlay`, `VfsProvider` SPI, `AccessPolicy`, `Promote`, `MemoryProvider`)
- `packages/provider-fs` — Local multi-directory & scoped isolation providers (`LocalDirProvider`, `ScopedLocalDirProvider`, `createAgentWorkspaceVfs`)
- `packages/sandbox` — Sandbox view projection engine (`prepareView`, `diffView`, `commitView`, `releaseView`, `gcViews`, `LeaseStore`)
- `packages/tools` — Harness-agnostic LLM tools (`LS`, `Read`, `Write`, `Edit`, `MultiEdit`, `Glob`, `Grep`, `Promote`) + framework adapters
- `packages/mcp` — Thin MCP Server (`stdio` and Streamable HTTP) + `agentvfs-mcp` CLI
- `packages/agentvfs` — Umbrella package re-exporting core, provider-fs, sandbox, and tools

## Building a New Heterogeneous Provider

We warmly welcome community providers implementing `VfsProvider` (e.g., S3/OSS, PostgreSQL, Git, Notion, Google Drive, HTTP APIs). See [`docs/custom-providers.md`](./docs/custom-providers.md) for the SPI contract and conformance checklist.

## Pull Request Checklist

- Keep `@agentvfs/core`, `@agentvfs/provider-fs`, and `@agentvfs/sandbox` free of third-party runtime dependencies.
- Never leak host absolute filesystem paths inside `VfsError` messages or hints.
- Add unit and security regression tests under `tests/`.
- Run `npm run verify` before opening a PR.
