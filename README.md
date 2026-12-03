<div align="center">

<img src="./docs/assets/hero-banner.svg" alt="AgentVFS — Plan 9-style Virtual File System & Sandbox Projection for AI Agent Harnesses" width="100%" />

<br />
<br />

**简体中文** · [English](./README.en.md)

[![CI](https://github.com/Zuckli/agentvfs/actions/workflows/ci.yml/badge.svg)](https://github.com/Zuckli/agentvfs/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6.svg)](https://www.typescriptlang.org/)
[![Zero-Dep Core](https://img.shields.io/badge/@agentvfs%2Fcore-0%20runtime%20deps-10B981.svg)](./packages/core/package.json)

<p>
  <strong>面向 AI Agent Harness 的 Plan 9 风格虚拟文件系统（VFS）与沙箱视图投影层。</strong><br />
  将多个物理目录、租户隔离区、隐藏会话草稿区与可插拔异构后端统一为一棵干净的逻辑目录树，<br />
  并原生提供 <strong>Overlay 遮蔽、显式 Promote、ETag CAS、沙箱视图回写</strong> 以及 <strong>多框架 Tool 适配与 MCP Server</strong>。
</p>

[快速上手](#-快速上手) · [架构设计](#-核心架构) · [沙箱投影协议](#-沙箱视图投影) · [工具与 MCP](#-llm-工具集与-mcp-server) · [异构扩展与路线图](#-异构后端与路线图)

</div>

---

## 为什么需要 AgentVFS？

当 AI Agent 从单人本地 Demo 走向**多用户、多任务、主子 Agent 协作与带沙箱执行**的生产 Harness 时，直接把宿主目录或单一存储暴露给 LLM 工具会迅速遇到 5 个结构性问题：

1. **多源目录割裂**：只读技能/知识库、团队共享资产、个人草稿、临时执行产物分散在不同路径或后端，Prompt 被迫硬编码大量物理路径约定。
2. **多角色 / 多会话隔离困难**：同一工作空间内，用户 A 与用户 B 的私有草稿不能互相串读，但主 Agent 派生的子 Agent 又需要共享父会话的 `.session/` 临时区。
3. **误写与并发覆盖**：Agent 容易误改只读共享文件，或在并行工具调用时无感知地互相覆盖内容。
4. **沙箱直挂风险极高**：把宿主多租户目录直接 bind-mount 进 Bash / Python / Docker 容器，存在越权遍历、软链接/硬链接逃逸、命令失败留下脏文件等安全隐患。
5. **框架绑定与重复造轮子**：同一套文件读写、Glob/Grep、权限校验和错误自愈逻辑在 Vercel AI SDK、Mastra、Pi、OpenAI 与 MCP 之间反复重写。

| 能力维度 | 直接暴露宿主目录 | 单一云存储 API | **AgentVFS** |
| :--- | :---: | :---: | :---: |
| 多目录 / 多源统一逻辑目录树（Mount Table） | ✗ | ✗ | **✓** |
| Overlay 分层合并、遮蔽与 Copy-on-Write | ✗ | ✗ | **✓** |
| 按 `actor / scope / rootSession` 自动 HMAC 物理隔离 | ✗ | 需手写 | **✓** |
| 跨 Scope 细粒度只读授权（`stableId` Grants） | ✗ | ✗ | **✓** |
| 隐藏挂载（如 `.session/` 仅显式路径可见） | ✗ | ✗ | **✓** |
| 受保护层显式发布（`Promote` + ETag CAS） | ✗ | ✗ | **✓** |
| 沙箱视图投影（RO+RW 拆分、租约、失败留存 `.session/`、全量 CAS 原子回写） | ✗ | ✗ | **✓** |
| 框架无关标准工具集 + MCP Server | ✗ | ✗ | **✓** |

---

## 核心架构

<p align="center">
  <img src="./docs/assets/architecture.svg" alt="AgentVFS Layered Architecture" width="100%" />
</p>

### 包结构（Monorepo）

| Package | 依赖特点 | 职责说明 |
| :--- | :--- | :--- |
| **`@agentvfs/core`** | **0 运行时依赖** | VFS 内核：路径规范化、最长前缀 Mount Table、Overlay/Union、隐藏挂载、`AccessContext`/`AccessPolicy`、`vfs1:` 稳定 ID、ETag CAS、Glob/Grep、`VfsProvider` SPI、`MemoryProvider`。 |
| **`@agentvfs/provider-fs`** | **0 第三方依赖** | `LocalDirProvider`（`O_NOFOLLOW` 防软链逃逸 + 原子 rename + 每路径互斥锁）、`ScopedLocalDirProvider`（HMAC 分桶隔离 + 配额 + `cloneScope` + TTL GC）、`createAgentWorkspaceVfs` 开箱预设。 |
| **`@agentvfs/sandbox`** | **0 第三方依赖** | 沙箱视图投影引擎（`SandboxViewManager`）：`prepareView → diffView → commitView → releaseView → gcViews`，内置 `MemoryLeaseStore` / `FileLeaseStore`。 |
| **`@agentvfs/tools`** | `zod` | 8 个面向 LLM 的标准工具（`LS`、`Read`、`Write`、`Edit`、`MultiEdit`、`Glob`、`Grep`、`Promote`），带宿主机路径脱敏与自愈提示，以及 **Vercel AI SDK / Mastra / Pi / OpenAI** 适配器。 |
| **`@agentvfs/mcp`** | `@modelcontextprotocol/sdk` | 极薄 MCP Server（`stdio` + 无状态 `Streamable HTTP`）及 JSON 配置驱动的 `agentvfs-mcp` CLI，零语义漂移。 |
| **`agentvfs`** | 伞包 | 一键统一导出 `core` + `provider-fs` + `sandbox` + `tools`。 |

> 深入原理请阅读 [架构设计文档](./docs/architecture.md) 与 [V1 规格说明](./docs/specs/2026-12-04-agentvfs-v1-design.md)。

---

## 快速上手

### 环境要求

- Node.js `>= 22`（原生 TypeScript / ESM 支持）

### 1. 本地克隆与验证

```bash
git clone https://github.com/Zuckli/agentvfs.git
cd agentvfs
npm install
npm run verify
```

### 2. 将多个物理目录融合为一棵隔离的统一 VFS 目录树

```ts
import {
  createAgentWorkspaceVfs,
  LocalDirProvider,
  type AccessContext,
} from 'agentvfs';

// 一键组装：私有隔离层 + 只读共享层（Overlay）+ 隐藏 .session/ + 只读 skills/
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

// 1. 写入隐藏会话草稿（LS 根目录默认隐藏，主子 Agent 通过 rootSessionId 共享）
await vfs.writeText(alice, { filePath: '.session/notes.md' }, 'Draft outline...', {
  expectedEtag: null,
});

// 2. 写入私有工作区文件（按 HMAC(workspace, actor, scope) 物理隔离）
const created = await vfs.writeText(alice, { filePath: 'proposal.md' }, '# Q4 Proposal', {
  expectedEtag: null,
});

// 3. 统一列出根目录（自动合并 private + shared + skills，并隐藏 .session/）
const root = await vfs.list(alice);
console.log(root.entries.map((e) => e.logicalPath));

// 4. 经用户或策略确认后，显式 Promote 发布到受保护的 shared 层
await vfs.promote(alice, {
  sourcePath: 'proposal.md',
  targetPath: 'published/q4-proposal.md',
  targetLayerId: 'shared',
});
```

---

## 沙箱视图投影

<p align="center">
  <img src="./docs/assets/sandbox-lifecycle.svg" alt="Sandbox View Projection Lifecycle" width="100%" />
</p>

永远不要将宿主多租户存储目录直接挂载到不可信容器。使用 `@agentvfs/sandbox` 按次物化租约视图，执行完毕后通过全量前置校验与 CAS 原子提交：

```ts
import { SandboxViewManager, FileLeaseStore } from 'agentvfs';

const views = new SandboxViewManager({
  vfs,
  viewsRoot: './data/sandbox-views',
  leaseStore: new FileLeaseStore('./data/sandbox-views'),
});

// 1. 物化视图（split-ro-work 模式：sourceDir 供容器 :ro 挂载，workDir 供容器 :rw 挂载）
const view = await views.prepareView(alice, { mode: 'split-ro-work' });

// 2. 在 Docker / microVM / 子进程中执行不可信脚本...
const exitCode = await runUntrustedContainer({
  roMount: view.sourceDir,
  rwMount: view.workDir,
});

// 3. 对比 diff 并原子回写
//    - 若 exitCode !== 0：自动阻断正式目录写入，但 retainOnFailure 默认保留 .session/ 报错日志供下一轮排查
//    - 若 exitCode === 0：全量预检 Symlink/Hardlink/实时 ACL/基线 ETag CAS，全部通过才写入
const receipt = await views.commitView(alice, {
  viewId: view.viewId,
  lease: view.lease,
  paths: exitCode === 0 ? ['reports/q4-total.md'] : [],
  commandExitCode: exitCode,
  retainOnFailure: true,
});

// 4. 释放视图（热复用 generation inode，适配预挂载 Pod）
await views.releaseView(alice, view.viewId, view.lease);
```

> 完整契约、安全不变量与分布式 `LeaseStore` 扩展指南请见 [沙箱视图投影协议](./docs/sandbox-protocol.md)。

---

## LLM 工具集与 MCP Server

### 1. 内置 8 个标准 Agent 工具 + 4 种主流框架适配器

```ts
import {
  createVfsToolset,
  toVercelAiTools,
  toMastraTools,
  toPiTools,
  toOpenAiToolDefinitions,
} from 'agentvfs';

// 获取标准工具定义：LS, Read, Write, Edit, MultiEdit, Glob, Grep, Promote
const toolset = createVfsToolset(vfs, () => currentAccessContext);

const vercelTools = toVercelAiTools(toolset);       // Vercel AI SDK
const mastraTools = toMastraTools(toolset);         // Mastra
const piTools     = toPiTools(toolset);             // Pi / EvoCrew
const openaiTools = toOpenAiToolDefinitions(toolset); // OpenAI Function Calling
```

- **结构化自愈错误**：错误统一返回 `{ ok: false, error: { code, message, retryable, hint } }`，并自动剥离任何宿主机绝对路径，防止路径泄露。
- **二进制与图片感知**：`Read` 内置文件头魔数嗅探，自动区分 UTF-8 文本（支持 `offset`/`limit` 行号切片）、常见位图图片与不可读二进制文件。

### 2. 作为 MCP Server 接入 Claude Code / Cursor / Python Harness

```bash
# stdio 模式
node packages/mcp/dist/cli.js --config examples/04-mcp-server/vfs.example.json --transport stdio

# Streamable HTTP 模式
node packages/mcp/dist/cli.js --config examples/04-mcp-server/vfs.example.json --transport http --port 3333
```

支持同时暴露全部 8 个标准 VFS 工具与 `vfs:///` 只读资源接口，详细配置见 [`examples/04-mcp-server/README.md`](./examples/04-mcp-server/README.md)。

---

## 可运行示例

仓库内置 4 个开箱即用的端到端示例，可直接运行体验：

```bash
# 1. 多目录融合 + Overlay 遮蔽 + 主子 Agent 共享 .session/ + Promote 发布
npm run example:overlay

# 2. 真实子进程沙箱投影：先验证失败退出留存 .session/ 日志，再验证成功 CAS 原子回写
npm run example:sandbox

# 3. ~85 行自定义异构只读 VfsProvider（模拟 SaaS/数据库挂载到 /sources/catalog/**）
npm run example:provider
```

示例目录一览：
- [`examples/01-multi-dir-overlay`](./examples/01-multi-dir-overlay/run.ts)
- [`examples/02-sandbox-projection`](./examples/02-sandbox-projection/run.ts)
- [`examples/03-custom-virtual-provider`](./examples/03-custom-virtual-provider/run.ts)
- [`examples/04-mcp-server`](./examples/04-mcp-server/README.md)

---

## 异构后端与路线图

我们对 **V1 当前已交付能力** 与 **后续规划能力** 保持完全透明：

### V1 当前内置（已完整实现并通过测试验证）
- **核心内核（`@agentvfs/core`）**：统一逻辑目录树、最长前缀 Mount Table、Overlay/Union、隐藏挂载、`AccessContext`/`AccessPolicy`、跨 Scope 只读 `grants`、ETag CAS、Glob/Grep、以及完整的 `VfsProvider` SPI 与 `ProviderCapabilities` 能力矩阵。
- **多目录本地文件系统与隔离（`@agentvfs/provider-fs`）**：`LocalDirProvider`、`ScopedLocalDirProvider`（HMAC 分桶隔离、配额、克隆、TTL 回收）、`createAgentWorkspaceVfs`。
- **内存后端**：`MemoryProvider`（适合单测、Eval 与临时虚拟挂载）。
- **自定义异构挂载示范**：通过实现 `VfsProvider` 接口（参见 [`examples/03-custom-virtual-provider/run.ts`](./examples/03-custom-virtual-provider/run.ts) 与 [自定义 Provider 指南](./docs/custom-providers.md)），现在即可将任意数据库或 API 挂载进统一目录树。
- **沙箱视图投影、工具集、多框架适配器与 MCP Server**。

### Roadmap（规划中）
- [ ] `@agentvfs/provider-s3`：S3 / R2 / 阿里云 OSS 对象存储 Provider（支持 `If-Match`/`If-None-Match` 条件 CAS 与 Range 读）
- [ ] `@agentvfs/provider-postgres`：PostgreSQL 事务化文档/对象存储 Provider（支持行级版本 CAS）
- [ ] `@agentvfs/provider-git`：Git 仓库只读快照与分支隔离视图 Provider
- [ ] `@agentvfs/provider-http`：Notion / Confluence / Google Drive 等只读知识源连接器
- [ ] 分布式 `LeaseStore` 实现（PostgreSQL / Redis），支持多 Pod Kubernetes 集群共享视图存储
- [ ] 可观测性 Hook 与 OpenTelemetry Trace 集成

---

## 文档导航

- [架构设计详解](./docs/architecture.md)
- [沙箱视图投影协议 (`agentvfs-sandbox.v1`)](./docs/sandbox-protocol.md)
- [编写自定义异构 `VfsProvider`](./docs/custom-providers.md)
- [V1 完整设计规格](./docs/specs/2026-12-04-agentvfs-v1-design.md)
- [安全策略与威胁模型](./SECURITY.md)
- [贡献指南](./CONTRIBUTING.md)

---

## 许可证

基于 [MIT License](./LICENSE) 开源。
