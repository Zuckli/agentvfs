# Sandbox View Projection Protocol (`agentvfs-sandbox.v1`)

![Sandbox View Projection Lifecycle](./assets/sandbox-lifecycle.svg)

---

## 1. Why Project Instead of Bind-Mounting?

Directly bind-mounting multi-tenant host storage into a Bash / Python / Docker container creates four severe failure modes:

1. **Cross-tenant / cross-scope leakage**: A shell command can traverse or inspect sibling directories on the same mount.
2. **Symlink & hardlink smuggling**: Untrusted code can drop a symlink to `/etc/passwd` or a hardlink to a read-only asset and trick the host into committing it back.
3. **Dirty partial writes on failure**: A crashing script leaves half-written files directly inside formal workspace directories.
4. **Silent overwrites**: Concurrent agent turns or user edits get clobbered with no conflict detection.

`@agentvfs/sandbox` solves this with a deterministic, lease-guarded 5-step projection lifecycle:

```text
prepareView  ──▶  [Untrusted Execution]  ──▶  diffView  ──▶  commitView  ──▶  releaseView (+ gcViews)
```

---

## 2. View Modes

| Mode | Physical Layout | Recommended Use |
| --- | --- | --- |
| `split-ro-work` *(default)* | `sourceDir/` (read-only snapshot) + `workDir/` (writable workspace + `.session/`) | Docker / Kubernetes / microVM sandboxes mounting `sourceDir` as `:ro` and `workDir` as `:rw`. |
| `single-work` | Single `workDir/` materialized with full baseline manifest | Local subprocess runners where separate RO/RW mounts are unavailable. |

---

## 3. Lifecycle Contract

### Step 1: `prepareView(ctx, options?)`

- Computes a deterministic `viewId` bound to `(workspaceId, principal.id, scopeId, rootSessionId, sorted grants)`.
- Acquires a per-view lock via `LeaseStore.withViewLock`.
- If an **active, unexpired lease** already exists for `viewId`, throws `VFS_VIEW_BUSY` (retryable) to prevent two concurrent runs from trampling the same view directory.
- **Generation reuse vs. rotation**:
  - After a **clean `releaseView`**, reusing the view keeps the same `generation` directory inode (`reuseReleasedGeneration: true`) — ideal for warm Kubernetes Pods with pre-mounted subPaths.
  - After a **lease expiration / crash**, `prepareView` rotates to a brand-new `generation` directory and sweeps the old one, preventing stale processes from writing into the new view.
- Materializes selected files (all visible files, explicit `paths`, or explicit `fileIds`) plus `scratchPrefixes` (default `['.session']`) using atomic no-symlink writes.
- Records a SHA-256 baseline `manifest` in `LeaseStore`.

### Step 2: Untrusted Execution

Mount or pass `view.sourceDir` (`:ro`) and `view.workDir` (`:rw`) to your container, microVM, or child process.

### Step 3: `diffView(ctx, viewId, lease)`

Inspects `workDir` against the baseline `manifest` using `lstat`:
- Classifies changes into `formal` (`created`, `modified`, `deleted`) and `scratch` (`.session/**`).
- Reports and skips unsafe artifacts (`skippedSymlinks`, `skippedHardlinks`, `skippedQuota`).

### Step 4: `commitView(ctx, options)`

Enforces **all-or-nothing pre-validation** before mutating any formal VFS node:

1. **Lease & Live Identity Verification**: Validates `viewId`, `lease`, expiration, and recomputes `identityHash` from the *live* `ctx` (including `ctx.grants`). If a grant or scope was revoked after `prepareView`, commit fails immediately with `VFS_PERMISSION_DENIED`.
2. **Non-Zero Exit Code Policy (`retainOnFailure`)**:
   - If `commandExitCode !== 0` and `paths.length > 0`, formal commit is blocked with `VFS_PERMISSION_DENIED`.
   - If `commandExitCode !== 0`, `paths.length === 0`, and `retainOnFailure: true` *(default)*, `.session/` scratch deltas (logs, intermediate traces, partial outputs) are still synced back to VFS so the next agent turn can diagnose and recover!
3. **Security & Path Pre-Checks**:
   - Rejects any `paths` targeting `.session/` scratch prefixes (scratch syncs automatically; formal commits must explicitly name formal paths).
   - Rejects symlinks, hardlinks (`nlink > 1`), non-regular files, and files exceeding `maxSingleFileBytes` / `maxTotalBytes`.
   - Rejects writes targeting read-only mounts or read-only files in `split-ro-work` mode (`VFS_READONLY`).
4. **All-or-Nothing CAS Pre-Check**:
   - Compares every file in `paths` against its baseline `etag` (or `null` for new files) *before* writing a single byte.
   - If any file changed in VFS since `prepareView`, aborts the entire commit with `VFS_CONFLICT`.
5. **Concurrent Scratch Delete Protection**:
   - If the sandbox deleted a `.session/` file, `commitView` verifies the current VFS file's SHA-256 still matches the baseline before deleting. If another concurrent turn updated that scratch file, the delete is safely skipped (`skippedConcurrentDeletes`).

### Step 5: `releaseView(ctx, viewId, lease)` & `gcViews(options?)`

- `releaseView`: Empties `sourceDir` and `workDir` contents while preserving the generation inode for warm reuse, and marks the lease released.
- `gcViews`: Scans `LeaseStore.listExpired` and `viewsRoot` on disk to reclaim expired views and orphaned directories left behind by host crashes.

---

## 4. Scaling `LeaseStore` to Multi-Pod Deployments

AgentVFS ships with:
- `MemoryLeaseStore` (single process / tests)
- `FileLeaseStore` (single host / persistent restart recovery)

For multi-pod Kubernetes clusters sharing a PVC or networked view storage, implement the 6-method `LeaseStore` interface backed by PostgreSQL (`SELECT ... FOR UPDATE`) or Redis (`SET NX PX` + Lua).
