# AgentVFS Architecture

> Plan 9-inspired virtual namespace, layered overlays, access isolation, and capability-driven providers for AI Agent Harnesses.

![AgentVFS Layered Architecture](./assets/architecture.svg)

---

## 1. Core Thesis

AI agents operate in a fundamentally different environment than human IDE users:

1. **Multi-source context**: A single agent turn frequently needs to read read-only knowledge/skills, read shared team artifacts, draft into an isolated private workspace, store temporary tool output in a scratchpad, and query external structured data — all without knowing where each physical directory or service lives.
2. **Multi-principal & multi-scope isolation**: Two users in the same workspace (or two tasks run by the same user) must not leak drafts into each other's directory listing, while a sub-agent spawned by a parent turn *does* need to share the parent turn's `.session/` scratchpad.
3. **Untrusted sandbox execution**: Shell/Python tools cannot safely bind-mount raw multi-tenant directories. Execution needs a clean materialized view with explicit, conflict-checked write-back.
4. **Harness & transport independence**: File system semantics belong in a runtime kernel, not duplicated ad-hoc inside Vercel AI SDK, Mastra, LangGraph, or MCP prompts.

AgentVFS addresses all four concerns in a small, strictly layered monorepo.

---

## 2. Mount Table & Longest-Prefix Routing

Every logical path inside AgentVFS is normalized into a clean, relative, POSIX-style path (`a/b/c.md`, never leading `/`, no `..`, no NUL bytes, no Windows drive letters).

A `VirtualFileSystem` holds a Mount Table sorted by prefix specificity:

- **Direct Mount (`kind: 'direct'`)**: Maps a prefix (e.g. `skills`, `.session`, `sources/catalog`) to a single `VfsProvider`.
- **Overlay Mount (`kind: 'overlay'`)**: Maps a prefix (commonly `''`, the logical root) to an ordered stack of layers `[upper, ..., lower]`:
  - **Reads & `stat`**: Walk layers top-to-bottom; the first matching entry wins (**shadowing**).
  - **Listings (`list`)**: Union entries across layers, deduplicating by path with upper layers taking precedence.
  - **Writes (`writePolicy`)**:
    - `edit-in-place-or-upper` *(default)*: If the file already exists in a writable layer, edit it there; if it exists only in a read-only lower layer, copy-on-write into the topmost writable upper layer; if new, create in the topmost writable upper layer.
    - `copy-on-write`: Always writes into the topmost writable upper layer.
    - `upper-only`: Rejects writes if the topmost layer is read-only.
- **Hidden Mounts (`hidden: true`)**: Excluded from root/parent `list`, `glob`, and `grep` unless explicitly targeted by prefix (for example `.session/`). This keeps workspace listings clean while letting agents read and write intermediate artifacts directly.
- **Synthesized Virtual Directories**: Mounting `sources/catalog/kb` automatically synthesizes `sources/` and `sources/catalog/` in `list` and `stat` without creating empty directories on disk.

---

## 3. Identity, Scoped Isolation & Explicit Grants

Every VFS operation takes an immutable `AccessContext`:

```ts
export interface AccessContext {
  workspaceId: string;
  principal: { kind: 'user' | 'agent' | 'service'; id: string; roles?: string[] };
  tenantId?: string;
  scopeId?: string;
  sessionId?: string;
  rootSessionId?: string;
  grants?: readonly string[]; // Explicit read-only stableIds across scopes
}
```

### Physical Isolation via `ScopedLocalDirProvider`

`ScopedLocalDirProvider` derives isolated physical sub-directories on disk using HMAC-SHA256 (`privateSalt`) so raw actor/scope identifiers never appear directly in host paths and path traversal is impossible:

| `scopeBy` Mode | Derived Isolation Key | Typical Use Case |
| --- | --- | --- |
| `'actor-scope'` *(default)* | `(workspaceId, principal.id, scopeId)` | Per-user, per-task private draft layer |
| `'actor'` | `(workspaceId, principal.id)` | Per-user personal files shared across tasks |
| `'root-session'` | `(workspaceId, rootSessionId ?? sessionId ?? principal.id)` | `.session/` scratchpad shared by main agent & spawned sub-agents |
| `'tenant'` | `(workspaceId, tenantId)` | Tenant-wide shared storage |
| Custom function | `(ctx) => string` | Any domain-specific isolation hierarchy |

### Cross-Scope Read-Only Grants

Sometimes an agent running in `scope-b` needs read-only reference access to a specific artifact created in `scope-a` without exposing all of `scope-a`.

AgentVFS supports this via **opaque stable IDs** (`vfs1:<base64url>`):
1. Every resolved node carries a `stableId` encoding `(mountId, logicalPath, layerId, ownerId, scopeId)`.
2. Passing `ctx.grants = [stableId]` grants **read-only** `resolveById` / `read` access to that exact file (and allows projecting it into a read-only sandbox view) without opening directory listings or write privileges on the source scope.

---

## 4. Concurrency Control (CAS) & Explicit Promotion

- **Optimistic Concurrency (`expectedEtag`)**:
  - `expectedEtag: null` → create-only (`VFS_ALREADY_EXISTS` if present).
  - `expectedEtag: 'sha256:...'` → update-only (`VFS_CONFLICT` if changed concurrently).
  - `expectedEtag: undefined` → unconditional upsert.
- **Explicit Promotion (`vfs.promote`)**:
  - Protected layers (e.g., team-wide `shared/`) can be configured with `readonly: true, promoteTarget: true`.
  - Normal `Write` / `Edit` calls cannot accidentally mutate protected shared files.
  - Publishing a verified draft requires an explicit `Promote` call (with optional `expectedTargetEtag` CAS and optional `deleteSource`), leaving a clear audit trail.

---

## 5. Package Dependency Graph

```text
@agentvfs/core          (0 runtime deps — kernel, SPI, AccessPolicy, MemoryProvider)
  ├── @agentvfs/provider-fs   (0 third-party deps — Node fs/crypto only)
  ├── @agentvfs/sandbox       (0 third-party deps — View projection, LeaseStore, CAS commit)
  ├── @agentvfs/tools         (zod — 8 tools + Vercel AI / Mastra / Pi / OpenAI adapters)
  └── @agentvfs/mcp           (@modelcontextprotocol/sdk + zod — stdio & Streamable HTTP)
agentvfs                (umbrella package re-exporting core, provider-fs, sandbox, tools)
```
