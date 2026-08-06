<div align="center">

<img src="./docs/assets/hero-banner.svg" alt="AgentVFS — Plan 9-style Virtual File System & Sandbox Projection for AI Agent Harnesses" width="100%" />

<br />
<br />

[简体中文](./README.md) · **English**

[![CI](https://github.com/Zuckli/agentvfs/actions/workflows/ci.yml/badge.svg)](https://github.com/Zuckli/agentvfs/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6.svg)](https://www.typescriptlang.org/)
[![Zero-Dep Core](https://img.shields.io/badge/@agentvfs%2Fcore-0%20runtime%20deps-10B981.svg)](./packages/core/package.json)

<p>
  <strong>Plan 9-style Virtual File System (VFS) &amp; Sandbox View Projection Layer for AI Agent Harnesses.</strong><br />
  Unify multiple physical directories, tenant-isolated layers, hidden session scratchpads, and pluggable heterogeneous providers<br />
  into one clean logical directory tree — with <strong>Overlay shadowing, explicit Promote, ETag CAS, atomic sandbox commits, LLM tool adapters, and MCP</strong>.
</p>

[Quick Start](#-quick-start) · [Architecture](#-architecture) · [Sandbox Projection](#-sandbox-view-projection) · [Tools & MCP](#-llm-toolset--mcp-server) · [Roadmap](#-heterogeneous-providers--roadmap)

</div>

---

## Why AgentVFS?

When an AI agent evolves from a single-user local script into a **multi-user, multi-scope, sub-agent + sandbox production harness**, exposing raw host folders or a single object store directly to LLM tools breaks down quickly:

1. **Fragmented multi-source context**: Read-only skills/knowledge, team-shared documents, per-user private drafts, temporary scratch files, and external API records live in separate places, forcing brittle host paths into prompts.
2. **Complex isolation boundaries**: User A's private drafts must stay invisible to User B in the same workspace, while a spawned sub-agent *does* need to share its parent turn's `.session/` scratchpad.
3. **Accidental mutations & lost updates**: Agents overwrite protected shared files or clobber concurrent edits without optimistic concurrency checks.
4. **Unsafe sandbox bind-mounts**: Mounting raw multi-tenant directories into Bash/Python/Docker containers invites sibling traversal, symlink/hardlink smuggling, and dirty partial writes on command failure.
5. **Harness lock-in**: File tools, error recovery hints, glob/grep, and ACL checks get rewritten over and over across Vercel AI SDK, Mastra, Pi, OpenAI, and MCP.

| Capability | Raw Host Directory | Single Cloud Bucket API | **AgentVFS** |
| :--- | :---: | :---: | :---: |
| Unified logical mount table across multiple directories & sources | ✗ | ✗ | **✓** |
| OverlayFS-style layer merging, shadowing & Copy-on-Write | ✗ | ✗ | **✓** |
| HMAC-isolated directories by `actor / scope / rootSession` | ✗ | DIY | **✓** |
| Fine-grained cross-scope read-only grants via `stableId` | ✗ | ✗ | **✓** |
| Hidden mounts (`.session/` invisible to root `LS`/`Glob`/`Grep`) | ✗ | ✗ | **✓** |
| Explicit `Promote` into protected layers with ETag CAS | ✗ | ✗ | **✓** |
| Sandbox view projection (RO+RW split, lease, `retainOnFailure`, all-or-nothing CAS) | ✗ | ✗ | **✓** |
| Framework-agnostic LLM toolset + MCP server | ✗ | ✗ | **✓** |

---

## Architecture

<p align="center">
  <img src="./docs/assets/architecture.svg" alt="AgentVFS Layered Architecture" width="100%" />
</p>

### Packages

| Package | Dependencies | Responsibility |
| :--- | :--- | :--- |
| **`@agentvfs/core`** | **0 runtime deps** | VFS kernel: path normalizer, longest-prefix Mount Table, Overlay/Union, hidden mounts, `AccessContext`/`AccessPolicy`, `vfs1:` stable IDs, ETag CAS, Glob/Grep, `VfsProvider` SPI, `MemoryProvider`. |
| **`@agentvfs/provider-fs`** | **0 third-party deps** | `LocalDirProvider` (`O_NOFOLLOW` traversal guard + atomic rename + per-path mutex), `ScopedLocalDirProvider` (HMAC isolation + quotas + `cloneScope` + TTL GC), `createAgentWorkspaceVfs` preset. |
| **`@agentvfs/sandbox`** | **0 third-party deps** | `SandboxViewManager` (`prepareView → diffView → commitView → releaseView → gcViews`) with `MemoryLeaseStore` and `FileLeaseStore`. |
| **`@agentvfs/tools`** | `zod` | 8 harness-agnostic LLM tools (`LS`, `Read`, `Write`, `Edit`, `MultiEdit`, `Glob`, `Grep`, `Promote`) with host-path scrubbing, self-recovery hints, and **Vercel AI SDK / Mastra / Pi / OpenAI** adapters. |
| **`@agentvfs/mcp`** | `@modelcontextprotocol/sdk` | Thin MCP server (`stdio` + stateless `Streamable HTTP`) and JSON-configured `agentvfs-mcp` CLI. |
| **`agentvfs`** | Umbrella | Re-exports `core`, `provider-fs`, `sandbox`, and `tools` from one entry point. |

> See [Architecture Guide](./docs/architecture.md) and the [V1 Design Spec](./docs/specs/2026-08-06-agentvfs-v1-design.md) for full details.

---

## Quick Start

### Requirements

- Node.js `>= 22`

### 1. Clone & Verify

```bash
git clone https://github.com/Zuckli/agentvfs.git
cd agentvfs
npm install
npm run verify
```

### 2. Unify Multiple Physical Directories into One Isolated VFS

```ts
import {
  createAgentWorkspaceVfs,
  LocalDirProvider,
  type AccessContext,
} from 'agentvfs';

const { vfs } = createAgentWorkspaceVfs({
  privateSalt: process.env.AGENTVFS_SALT!,
  scratch: { rootDir: './data/scratch' },
  privateLayer: { rootDir: './data/private', scopeBy: 'actor-scope' },
  sharedLayer: { rootDir: './data/shared', writable: false, allowPromote: true },
  extraMounts: [
    {
      id: 'skills',
      prefix: 'skills',
      provider: new LocalDirProvider({ id: 'skills', rootDir: './data/skills', readonly: true }),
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

// 1. Write to hidden `.session/` scratchpad (shared with sub-agents via rootSessionId)
await vfs.writeText(alice, { filePath: '.session/notes.md' }, 'Draft outline...', {
  expectedEtag: null,
});

// 2. Write to Alice's HMAC-isolated private layer
await vfs.writeText(alice, { filePath: 'proposal.md' }, '# Q4 Proposal', {
  expectedEtag: null,
});

// 3. List unified root (merges private + shared + skills while hiding `.session/`)
const root = await vfs.list(alice);
console.log(root.entries.map((e) => e.logicalPath));

// 4. Explicitly promote verified artifact into the protected shared layer
await vfs.promote(alice, {
  sourcePath: 'proposal.md',
  targetPath: 'published/q4-proposal.md',
  targetLayerId: 'shared',
});
```

---

## Sandbox View Projection

<p align="center">
  <img src="./docs/assets/sandbox-lifecycle.svg" alt="Sandbox View Projection Lifecycle" width="100%" />
</p>

Never bind-mount raw multi-tenant directories into untrusted containers. Materialize lease-guarded views with `@agentvfs/sandbox`:

```ts
import { SandboxViewManager, FileLeaseStore } from 'agentvfs';

const views = new SandboxViewManager({
  vfs,
  viewsRoot: './data/sandbox-views',
  leaseStore: new FileLeaseStore('./data/sandbox-views'),
});

// 1. Materialize split-ro-work view (mount sourceDir :ro, workDir :rw)
const view = await views.prepareView(alice, { mode: 'split-ro-work' });

// 2. Run untrusted Bash / Python / Docker workload...
const exitCode = await runUntrustedContainer({
  roMount: view.sourceDir,
  rwMount: view.workDir,
});

// 3. Commit atomically with all-or-nothing CAS & symlink/hardlink guards
//    - exitCode !== 0 blocks formal paths while retaining `.session/` logs for debugging
const receipt = await views.commitView(alice, {
  viewId: view.viewId,
  lease: view.lease,
  paths: exitCode === 0 ? ['reports/q4-total.md'] : [],
  commandExitCode: exitCode,
  retainOnFailure: true,
});

// 4. Clean release (preserves generation inode for warm Pod reuse)
await views.releaseView(alice, view.viewId, view.lease);
```

> Read the full contract in [Sandbox View Projection Protocol](./docs/sandbox-protocol.md).

---

## LLM Toolset & MCP Server

### 1. 8 Standard Tools + 4 Framework Adapters

```ts
import {
  createVfsToolset,
  toVercelAiTools,
  toMastraTools,
  toPiTools,
  toOpenAiToolDefinitions,
} from 'agentvfs';

const toolset = createVfsToolset(vfs, () => currentAccessContext);

const vercelTools = toVercelAiTools(toolset);
const mastraTools = toMastraTools(toolset);
const piTools     = toPiTools(toolset);
const openaiTools = toOpenAiToolDefinitions(toolset);
```

### 2. MCP Server (`stdio` & `Streamable HTTP`)

```bash
node packages/mcp/dist/cli.js --config examples/04-mcp-server/vfs.example.json --transport stdio
node packages/mcp/dist/cli.js --config examples/04-mcp-server/vfs.example.json --transport http --port 3333
```

Exposes all 8 VFS tools plus `vfs:///` read-only resources for Claude Code, Cursor, Python/LangGraph, or any MCP client. See [`examples/04-mcp-server/README.md`](./examples/04-mcp-server/README.md).

---

## Runnable Examples

```bash
npm run example:overlay   # Multi-dir overlay, actor/sub-agent isolation & Promote
npm run example:sandbox   # Child process sandbox: exit=1 scratch retention + exit=0 CAS commit
npm run example:provider  # ~85-line custom heterogeneous VfsProvider mounted at /sources/catalog/**
```

---

## Heterogeneous Providers & Roadmap

We are explicit about what ships today in **V1** vs. what is planned next:

### Built into V1 (Implemented & Tested)
- **Zero-dep VFS Kernel (`@agentvfs/core`)** with capability-aware `VfsProvider` SPI (`ProviderCapabilities`).
- **Multi-directory Local Filesystem & Scoped Isolation (`@agentvfs/provider-fs`)**: `LocalDirProvider`, `ScopedLocalDirProvider` (HMAC sharding, quotas, `cloneScope`, TTL GC), and `createAgentWorkspaceVfs`.
- **In-memory backend**: `MemoryProvider` for tests, evals, and ephemeral mounts.
- **Custom heterogeneous provider blueprint**: Mount any database or REST API today by implementing `VfsProvider` (see [`examples/03-custom-virtual-provider/run.ts`](./examples/03-custom-virtual-provider/run.ts) and [Custom Provider Guide](./docs/custom-providers.md)).
- **Complete Sandbox View Projection, LLM Toolset, 4 Framework Adapters, and MCP Server**.

### Planned Roadmap
- [ ] `@agentvfs/provider-s3` — S3 / R2 / Aliyun OSS provider with conditional `If-Match` / `If-None-Match` CAS & range reads
- [ ] `@agentvfs/provider-postgres` — Transactional Postgres document/blob store with optimistic row versioning
- [ ] `@agentvfs/provider-git` — Read-only / branch-isolated Git tree projection
- [ ] `@agentvfs/provider-http` — Read-only SaaS knowledge connectors (Notion, Confluence, Drive)
- [ ] Distributed `LeaseStore` adapters (PostgreSQL / Redis) for multi-pod Kubernetes deployments
- [ ] OpenTelemetry tracing & audit hook middleware

---

## Documentation

- [Architecture Guide](./docs/architecture.md)
- [Sandbox View Projection Protocol (`agentvfs-sandbox.v1`)](./docs/sandbox-protocol.md)
- [Writing a Custom `VfsProvider`](./docs/custom-providers.md)
- [V1 Design Specification](./docs/specs/2026-08-06-agentvfs-v1-design.md)
- [Security Policy](./SECURITY.md)
- [Contributing Guide](./CONTRIBUTING.md)

---

## License

Released under the [MIT License](./LICENSE).
