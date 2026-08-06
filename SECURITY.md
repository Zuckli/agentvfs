# Security Policy

## Reporting a Vulnerability

AgentVFS is designed as a security boundary between AI agents, untrusted sandbox code, and host storage. If you discover a path traversal, symlink escape, TOCTOU race, cross-tenant isolation bypass, or sandbox writeback vulnerability:

1. **Do not** open a public GitHub issue with exploit details.
2. Please report it privately via GitHub Security Advisories at `https://github.com/Zuckli/agentvfs/security/advisories/new`.
3. Include reproduction steps, affected package(s), and any suggested mitigation.

We aim to acknowledge reports within 48 hours and publish a fix promptly.

## Security Model Boundaries

- **Trusted Host Context**: `AccessContext` (`workspaceId`, `principal`, `tenantId`, `scopeId`, `rootSessionId`, `grants`) MUST be derived from verified server-side identity, never from LLM tool arguments.
- **Symlink & Hardlink Confinement**: Local filesystem providers and sandbox commit paths reject symlinks (`O_NOFOLLOW` + per-segment `lstat` + `realpath`) and hardlinked files (`nlink !== 1`).
- **Sandbox Isolation**: `@agentvfs/sandbox` produces isolated directories and enforces CAS commit verification, but does **not** itself provide OS/container kernel isolation. Run untrusted commands inside an OS sandbox, Docker container, or Kubernetes Pod with read-only mounts for `sourceDir`.
