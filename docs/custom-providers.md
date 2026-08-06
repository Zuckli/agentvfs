# Writing a Custom `VfsProvider`

AgentVFS separates **namespace semantics** (mount table, overlay shadowing, access policies, glob/grep, tool schemas, sandbox projection) from **storage backends** via the minimal `VfsProvider` SPI in `@agentvfs/core`.

V1 ships with:
- `LocalDirProvider` & `ScopedLocalDirProvider` (`@agentvfs/provider-fs`) — multi-directory local filesystem unification with HMAC isolation, `O_NOFOLLOW`, atomic rename, quotas, and TTL GC.
- `MemoryProvider` (`@agentvfs/core`) — in-memory backend for unit tests, evals, and ephemeral mounts.

You can mount **any** heterogeneous data source — S3/OSS buckets, PostgreSQL tables, Git repositories, Notion/Confluence pages, or internal REST APIs — by implementing `VfsProvider`.

---

## 1. The `VfsProvider` Interface

```ts
import type {
  AccessContext,
  ProviderCapabilities,
  ProviderEntry,
  ProviderReadResult,
  ProviderWriteOptions,
  ProviderWriteResult,
  VfsProvider,
} from '@agentvfs/core';

export interface VfsProvider {
  readonly id: string;
  readonly kind: string; // e.g. 's3' | 'postgres' | 'git' | 'http' | 'virtual-api'
  readonly capabilities: ProviderCapabilities;

  stat(relPath: string, ctx: AccessContext): Promise<ProviderEntry | null>;
  list(relDir: string, ctx: AccessContext): Promise<ProviderEntry[]>;
  read(relPath: string, ctx: AccessContext): Promise<ProviderReadResult>;

  // Optional — implement only what your capabilities declare:
  readPrefix?(relPath: string, maxBytes: number, ctx: AccessContext): Promise<Uint8Array>;
  write?(relPath: string, content: Uint8Array, ctx: AccessContext, options?: ProviderWriteOptions): Promise<ProviderWriteResult>;
  delete?(relPath: string, ctx: AccessContext, options?: { expectedEtag?: string }): Promise<boolean>;
  mkdir?(relDir: string, ctx: AccessContext): Promise<void>;
}
```

### Capability Matrix (`ProviderCapabilities`)

Declare honest capabilities so the VFS kernel and tools automatically enforce guardrails without awkward runtime surprises:

| Capability | Meaning |
| --- | --- |
| `read` | Supports `read(relPath, ctx)` |
| `write` | Supports `write(...)`; setting `false` ensures `VFS_READONLY` on write attempts |
| `delete` | Supports `delete(...)` |
| `list` | Supports `list(relDir, ctx)` |
| `metadataOnly` | `stat()` works without fetching full file payloads (important for S3/OSS) |
| `byteRange` | Supports `readPrefix()` for cheap MIME sniffing / partial reads |
| `cas` | Provider natively enforces `expectedEtag` (`null` for create-only, string for update CAS) |
| `binary` | Supports arbitrary binary payloads |
| `directories` | Supports nested virtual or real directories |

---

## 2. Minimal Example (Read-Only Structured API Provider)

See [`examples/03-custom-virtual-provider/run.ts`](../examples/03-custom-virtual-provider/run.ts) for a complete runnable ~85-line implementation that mounts structured catalog records under `/sources/catalog/<team>/<id>.md` alongside a writable workspace mount — enabling unified `LS`, `Read`, `Glob`, and `Grep` across heterogeneous sources.

---

## 3. Provider Conformance Checklist

Before using a custom provider in production or publishing it as `@agentvfs/provider-*`, verify these invariants:

1. **Path normalization**: Expect `relPath` to be normalized POSIX relative (`""` for mount root, `"dir/file.md"` for nested paths). Never allow path traversal outside your backing root or namespace.
2. **Deterministic `etag`**: Use `etagFromBytes(bytes)` (from `@agentvfs/core`) or an equivalent content/version hash (`sha256:...` or strong S3 ETag) so CAS and sandbox diffing work reliably.
3. **Structured errors**: Throw `VfsError` with standard codes (`VFS_NOT_FOUND`, `VFS_ALREADY_EXISTS`, `VFS_CONFLICT`, `VFS_READONLY`, `VFS_QUOTA_EXCEEDED`, `VFS_PERMISSION_DENIED`) so LLM tools automatically return self-recovery hints.
4. **No host/internal leak in error messages**: Keep raw host paths, bucket secrets, or SQL fragments out of `VfsError.message`.
5. **CAS semantics (if `capabilities.cas === true`)**:
   - `expectedEtag === null`: fail with `VFS_ALREADY_EXISTS` if the key already exists.
   - `typeof expectedEtag === 'string'`: fail with `VFS_CONFLICT` if the key does not exist or its current ETag differs.
   - Return `writeState: 'created' | 'updated'`.
6. **Concurrency safety**: Guard read-modify-write sequences with per-key locks, conditional PUT (`If-None-Match` / `If-Match`), or database row locks.

---

## 4. Planned First-Party Providers (Roadmap)

- `@agentvfs/provider-s3` — S3 / R2 / Aliyun OSS with conditional `If-Match` / `If-None-Match` CAS and range reads.
- `@agentvfs/provider-postgres` — Transactional blob/document store with optimistic row versioning.
- `@agentvfs/provider-git` — Read-only / branch-isolated Git tree & commit projection.
- `@agentvfs/provider-http` — Read-only HTTP / SaaS knowledge connectors (Notion, Confluence, Drive).
