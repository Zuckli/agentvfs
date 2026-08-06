# AgentVFS v1 — 通用 Agent Harness 虚拟文件系统架构设计文档

- **项目名称**：`agentvfs`（GitHub 仓库：`https://github.com/Zuckli/agentvfs`，npm Scope：`@agentvfs/*`）
- **日期**：2026-08-06
- **状态**：Implemented (v0.1.0)
- **设计原则**：独立开源实现，领域无关，零特定业务域耦合

---

## 1. 意图与背景（Intent & Why）

当前的 AI Agent Harness（无论是 TypeScript 生态的 Mastra、Vercel AI SDK、Pi、EvoCrew，还是 Python/MCP 生态的 LangGraph、Claude Code）在接入文件能力时，普遍存在三个结构性断层：

1. **物理存储与 Agent 视角耦合**：每个框架都在重复手写裸 `fs.readFile / writeFile` 或 S3/OSS 包装工具。当一个 Agent 需要同时读取团队共享资产、写入用户个人草稿、读写会话临时演草纸、以及查阅只读技能/知识包时，模型被迫面对多套割裂的路径与工具。
2. **多租户与多会话目录隔离薄弱**：直接暴露宿主目录给 Agent 工具或子进程，极易出现跨用户/跨会话越权、符号链接逃逸、中间草稿污染正式目录树、以及并发写入静默覆盖等问题。
3. **代码执行沙箱与虚拟视图割裂**：不可信的代码执行环境（本地隔离工作目录、Docker 容器、K8s 沙箱 Pod）需要原生 POSIX 读写性能，但绝不能直接读写挂载底层共享存储卷；同时，对象存储 FUSE 挂载又缺乏高频小文件随机读写性能与事务型 CAS 写回语义。

**`agentvfs` 的定位**是面向 Agent Harness 的 **Plan 9 / OverlayFS 风格统一虚拟文件系统**：
- **对上（Agent 工具与沙箱）**：呈现一棵干净、统一的逻辑目录树，自带稳定文件身份（`stableId`）、乐观锁（`etag` CAS）、字节与分页预算以及结构化错误自恢复。
- **对下（存储与隔离层）**：通过 `Mount Table` + `Overlay` + `AccessContext` 把多个异构来源拼装到同一棵树下，同时完成租户/用户/作用域/会话级强隔离，并通过 **租约投影协议（Materialize → Lease → Diff & Commit → Release）** 安全桥接代码执行沙箱。
- **多源异构演进定位**：V1 生产级内置“多本地目录拼接 + 隔离目录 + 内存虚拟目录”后端，内核完全基于抽象的 `VfsProvider` SPI 设计；在架构、SPI 能力矩阵、示例与公开路线图中明确定位为**面向多源异构存储的 Agent 统一 VFS**（后续无缝扩展 S3/OSS、PostgreSQL、Git、HTTP/SaaS API 等 Provider）。

---

## 2. 目标、非目标与反目标（Goals / Non-Goals / Anti-Goals）

### 2.1 目标（Goals）
1. **统一逻辑目录树与多目录挂载（Mount Table + Overlay）**：支持将多个独立目录/后端按前缀挂载到同一逻辑树；支持在同一前缀下配置有序叠加层（如 `private` 上层覆盖 `shared` 只读下层），以及对根目录默认隐藏、显式路径可访问的 `hidden` 挂载点（如 `.session/`）。
2. **宿主主权的强隔离模型**：身份与边界完全由宿主构造的 `AccessContext`（`principal`, `tenantId`, `workspaceId`, `scopeId`, `rootSessionId`, `grants`）驱动；支持加盐 HMAC 物理隔离目录、同 owner 跨 `scopeId` 显式只读 `fileId` Grant、配额控制与全链路防路径穿越/防符号链接逃逸。
3. **跨层显式晋升（`Promote`）**：将“Agent 随手写草稿/私有文件”与“向共享/正式目录发布（含二进制文件）”解耦，提供带 `etag` CAS 和可选原子删源的 `promote` 原语。
4. **V1 即打通沙箱视图投影闭环**：提供 `prepareView → diffView → commitView → releaseView → gcViews` 完整生命周期，包含租约 TTL、`generation` 轮转防迟到写入污染、只读源+可写工作区/单目录基线双模式、命令失败态保留 `.session/` 增量同步、以及全有或全无（all-or-nothing）的 CAS 校验提交。
5. **Harness 无关的 LLM 工具层 + 生态适配 + 薄 MCP Server**：内置 `LS / Read / Write / Edit / MultiEdit / Glob / Grep / Promote` 8 个一等工具，提供零强绑定的 Vercel AI SDK / Mastra / Pi / OpenAI Function Calling 薄适配函数，并提供独立 `packages/mcp`（stdio + Streamable HTTP）供跨语言 Harness 直接接入。
6. **清晰的异构扩展口子与开箱即用开源体验**：`VfsProvider` SPI 显式建模能力矩阵，附可运行的自定义虚拟只读 Provider 示例、中英双语文档与端到端示例。

### 2.2 非目标（Non-Goals）
- **V1 不内置重型云厂商/数据库 Provider 客户端**：不捆绑 AWS SDK、Aliyun OSS SDK 或 Prisma/pg 客户端；这些作为 V2+ 独立可选包（`@agentvfs/provider-s3`、`@agentvfs/provider-postgres` 等）沿用 V1 的 `VfsProvider` SPI 实现。
- **V1 不做独立多 Pod HTTP 控制面 Daemon**：V1 以嵌入式库 + 薄 MCP Server 交付；独立 HTTP VFS 控制面作为后续在 `core + sandbox` 之上叠加的薄服务层演进。
- **不做 OS 内核态 FUSE / NFS 挂载**：避免跨平台驱动与容器 `CAP_SYS_ADMIN` 权限陷阱。
- **不自带容器编排器（Docker/K8s Controller）**：`@agentvfs/sandbox` 负责生成可挂载的物理视图目录、租约状态机、差量扫描与 CAS 回写校验；具体命令在本地子进程、Docker 还是 K8s Pod 中执行由调用方 Harness 自由对接。
- **不耦合任何特定业务对象模型**：不出现“交付物槽位 / 业务模板 / 审批流”等业务域概念；如有业务审批或对象绑定需求，由上层通过 Hook / Policy 扩展。

### 2.3 反目标（Anti-Goals）
- **绝不信任模型入参中的身份或物理路径**：模型永远只能传入相对逻辑路径或 `stableId`，严禁工具参数接受 `actorId`、`workspaceId`、`rootDir` 或泄露宿主绝对路径到错误消息中。
- **绝不向不可信执行环境直接暴露可写底层共享目录**：沙箱工作目录必须与真实存储隔离，正式目录的变更必须经由显式 `commitView` 校验通过后才回写。
- **绝不产生符号链接/硬链接逃逸与 TOCTOU 竞态**：所有本地文件系统遍历、物化与提交均禁用符号链接跟随（`O_NOFOLLOW` + 逐段 `lstat` + `realpath` 校验 + `nlink === 1` + 读前后 `stat` 校验）。
- **绝不产生多文件半提交状态**：`commitView` 在预校验（路径、权限、大小、只读、基线 `etag`）阶段任一失败即整批中止，不写入任何正式文件。
- **绝不混入原私有仓库专有代码、内部工单号或公司命名**。

---

## 3. 约束（Constraints）

- **运行环境**：Node.js `>=22.0.0`，纯 ESM（`"type": "module"`），TypeScript `5.x` strict 模式，Vitest 测试框架，MIT License。
- **极简依赖策略**：
  - `@agentvfs/core`：**0 第三方运行时依赖**（仅 `node:crypto`, `node:path` 等标准库）。
  - `@agentvfs/provider-fs`：**0 第三方运行时依赖**（仅 Node 标准库）。
  - `@agentvfs/sandbox`：**0 第三方运行时依赖**（仅 Node 标准库）。
  - `@agentvfs/tools`：仅依赖 `zod`（v4，用于参数校验与原生 JSON Schema 导出）；各框架适配器采用类型兼容的薄封装，不强依赖 `ai` / `@mastra/core` 等重包。
  - `@agentvfs/mcp`：仅依赖 `@modelcontextprotocol/sdk` 与 `zod`。
- **可测试性**：全部单元、安全边界与集成测试均在本地无外部服务（无需 Postgres/Docker/网络）即可在数秒内全量通过。

---

## 4. 架构路线权衡与决策（Approaches & Decision）

在设计阶段对比了三条路线，最终由项目负责人选定 **路线 A**：

| 维度 | 路线 A：模块化 TS 库 Monorepo + 薄 MCP（**已选定**） | 路线 B：独立 HTTP VFS 控制面服务 + 多语言 SDK | 路线 C：OS 级 FUSE / NFS 挂载 |
| --- | --- | --- | --- |
| **接入成本** | 极低，`npm install` 嵌入式接入，1 分钟跑通 | 高，需独立部署服务、DB 与鉴权网关 | 极高，需 macFUSE / Linux `CAP_SYS_ADMIN` |
| **多源异构扩展** | 直接实现 `VfsProvider` 接口即可插拔 | 需改服务端插件与协议 | 内核语义受限，难表达 CAS/工具元数据 |
| **沙箱安全边界** | 通过 `prepareView → commitView` 显式隔离与 CAS 提交 | 同左，天然支持多 Pod | 透明写盘与显式 CAS / 失败保留草稿哲学冲突 |
| **跨语言能力** | 通过薄 MCP Server（`packages/mcp`）覆盖 Python/外部框架 | 原生 REST + SDK | 依赖 OS 透明挂载 |
| **后续演进** | 成熟后可无痛在 `core + sandbox` 外套 HTTP 层演进至路线 B | 早期重心容易偏向运维网关 | 难以适配云原生无特权容器 |

---

## 5. 系统架构与核心契约（Detailed Design）

### 5.1 Monorepo 分包与依赖图

采用 npm workspaces（与 `Zuckli/evocrew` 保持一致的工程习惯），严格单向 DAG：

```text
agentvfs/
├── packages/
│   ├── core/          # @agentvfs/core        (0 deps)
│   ├── provider-fs/   # @agentvfs/provider-fs (depends: core)
│   ├── sandbox/       # @agentvfs/sandbox     (depends: core)
│   ├── tools/         # @agentvfs/tools       (depends: core, zod)
│   ├── mcp/           # @agentvfs/mcp         (depends: core, tools, @modelcontextprotocol/sdk, zod)
│   └── agentvfs/      # agentvfs              (umbrella package re-exporting core + provider-fs + sandbox + tools)
├── examples/
│   ├── 01-multi-dir-overlay/
│   ├── 02-sandbox-projection/
│   ├── 03-custom-virtual-provider/
│   └── 04-mcp-server/
├── docs/
│   ├── specs/
│   ├── architecture.md
│   ├── sandbox-protocol.md
│   └── custom-providers.md
├── README.md          # 中文主 README（含架构图、Quick Start、对比、Roadmap）
├── README.en.md       # 英文 README
├── CONTRIBUTING.md
├── SECURITY.md
└── LICENSE            # MIT
```

> **设计者提案**：增加一个轻量伞包 `packages/agentvfs`（对外发布包名 `agentvfs`），方便新用户 `npm i agentvfs` 一行上手，同时高级用户可按需单独安装 `@agentvfs/core`、`@agentvfs/sandbox` 等子包。

### 5.2 `@agentvfs/core` 核心模型与 SPI

#### 5.2.1 逻辑路径规范（`LogicalPath`）
- 统一为 POSIX 相对路径（分隔符 `/`），根目录表示为 `""`（工具入参省略或传入 `""` / `"."` 时归一化为 `""`；禁止传入绝对路径如 `/etc/passwd` 或含 `..`、`.`、空段 `a//b`、`\`、`\0`、ASCII `< 0x20`、单段长度 `> 255`、总长 `> 1024` 的路径）。
- 导出纯函数 `normalizeLogicalPath(raw, options?: { allowRoot?: boolean })`、`joinLogicalPath(...)`、`splitLogicalPath(...)`、`matchGlob(path, pattern)`。

#### 5.2.2 宿主可信上下文（`AccessContext`）
由宿主 Harness 在每次操作前构造或通过回调注入，永不接受模型透传：

```ts
export interface AccessPrincipal {
  kind: 'user' | 'agent' | 'service';
  id: string;
}

export interface AccessContext {
  workspaceId: string;
  principal: AccessPrincipal;
  tenantId?: string;
  /** 可选业务子域隔离键（如项目/分支/场景 ID）；null 表示默认根域 */
  scopeId?: string | null;
  /** 当前会话/线程 ID */
  sessionId?: string;
  /** 根会话 ID（主子 Agent 协作时子 Agent 继承父级 rootSessionId，用于共享 .session/） */
  rootSessionId?: string;
  /** 宿主显式签发的跨作用域只读文件 stableId 白名单 */
  grants?: readonly string[];
  /** 可选扩展属性，供自定义 Provider / Policy 使用 */
  attributes?: Readonly<Record<string, unknown>>;
}
```

#### 5.2.3 异构后端接口（`VfsProvider` SPI）
为未来的多源异构（S3/OSS、DB、Git、SaaS API）提供最小完备且有能力声明的抽象接口：

```ts
export type ProviderKind =
  | 'posix-dir'
  | 'memory'
  | 'object-store'
  | 'database'
  | 'git'
  | 'virtual-api'
  | (string & {});

export interface ProviderCapabilities {
  read: boolean;
  write: boolean;
  delete: boolean;
  list: boolean;
  /** 是否原生支持仅查元数据而不拉取完整内容 */
  metadataOnly: boolean;
  /** 是否支持字节范围前缀读取（用于 MIME 嗅探/大图预检） */
  byteRange: boolean;
  /** 是否支持基于 etag 的服务端 CAS 写入 */
  cas: boolean;
  /** 是否支持二进制内容 */
  binary: boolean;
  /** 是否支持显式目录节点 */
  directories: boolean;
}

export interface ProviderEntry {
  /** 相对于当前 Provider 挂载根的逻辑路径（无前导 /） */
  relPath: string;
  kind: 'file' | 'directory';
  size?: number;
  etag?: string;
  mimeType?: string;
  modifiedAt?: string;
  /** Provider 内部稳定标识；缺省由 core 基于 mountId + layerId + relPath 派生 */
  providerFileId?: string;
  readonly?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ProviderWriteOptions {
  /** null 表示仅允许新建（已存在抛 VFS_ALREADY_EXISTS）；string 表示 CAS 乐观锁；undefined 表示不检查 etag（内部/非 CAS 模式） */
  expectedEtag?: string | null;
  mimeType?: string;
}

export interface VfsProvider {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly capabilities: ProviderCapabilities;

  stat(relPath: string, ctx: AccessContext): Promise<ProviderEntry | null>;
  list(relDir: string, ctx: AccessContext): Promise<ProviderEntry[]>;
  read(relPath: string, ctx: AccessContext, options?: { maxBytes?: number }): Promise<{ bytes: Uint8Array; entry: ProviderEntry }>;
  readPrefix?(relPath: string, ctx: AccessContext, maxBytes: number): Promise<Uint8Array>;
  write?(relPath: string, bytes: Uint8Array, ctx: AccessContext, options?: ProviderWriteOptions): Promise<ProviderEntry>;
  delete?(relPath: string, ctx: AccessContext, options?: { expectedEtag?: string }): Promise<boolean>;
  /** 可选：按 Provider 稳定 ID 反查（用于跨作用域 Grant 读取或重命名稳定寻址） */
  resolveById?(providerFileId: string, ctx: AccessContext): Promise<ProviderEntry | null>;
}
```

#### 5.2.4 挂载表、叠加视图与隔离规则（`VirtualFileSystem`）

`VirtualFileSystem` 维护一张按前缀路由的 `Mount Table`，支持两种挂载原语：

1. **单后端挂载（`DirectMount`）**：
   - 字段：`id`, `prefix`（如 `""`、`".session"`、`"skills"`、`"sources/kb"`）、`provider`、`readonly?: boolean`、`hidden?: boolean`、`policy?: AccessPolicy`、`promoteTarget?: boolean`（是否允许作为 `Promote` 目标，默认跟随 `!readonly` 或可单独开启“常规写禁止、仅允许显式 Promote 写入”）。
2. **叠加挂载（`OverlayMount`）**：
   - 字段：`id`, `prefix`、`layers: Array<{ id: string; provider: VfsProvider; readonly?: boolean; promoteTarget?: boolean; scopeTag?: string }>`（数组顺序从高优先级到低优先级，索引 `0` 为最上层 `upper`）、`writePolicy: 'upper-only' | 'copy-on-write' | 'edit-in-place-or-upper'`（默认 `'edit-in-place-or-upper'`）。
   - **解析规则**：
     - **Read / Stat**：按 `layers` 从上到下查找第一个匹配且通过 `policy` 校验的层（upper 优先遮蔽 lower 同路径）。
     - **List / Walk / Glob / Grep**：合并所有层可见项并按 `logicalPath` 去重（保留最上层条目）；根目录遍历默认跳过 `hidden: true` 的挂载点，但当请求路径显式落在 `hidden` 前缀下（如 `path = ".session"` 或 `".session/foo"`）时正常路由进入。
     - **Write / Edit 语义**：
       - 新建文件（目标在所有层均不存在）：写入最上层可写层（`upper`）；若所有层均只读则抛 `VFS_READONLY`。
       - 修改已有文件：
         - `'upper-only'`：只允许修改已位于 `upper` 的文件，目标仅在 lower 时抛 `VFS_READONLY`；
         - `'copy-on-write'`：若命中只读 lower，将修改后的新版本写入 `upper`（需匹配传入的 lower `etag`，不改动 lower 原件）；
         - `'edit-in-place-or-upper'`（默认）：命中哪一层就在哪一层校验 `etag` 并写入；若命中的层是 `readonly: true`（如受保护的 `shared` 层），则抛 `VFS_READONLY` 并提示可通过 `Promote` 或写入新路径处理。
     - **稳定文件 ID（`stableId`）编码**：
       - 格式：`vfs1:<base64url(JSON({ m: mountId, l: layerId, p: relPath, f?: providerFileId }))>`（当 Provider 提供 `providerFileId` 时以 `f` 为准，否则以规范化相对路径兜底）。
       - 用 `resolveById(ctx, stableId)` 可在同名多版本/多命名空间场景精确命中目标层，并允许在 `ctx.grants` 包含该 `stableId` 时放行跨 `scopeId` **只读**访问（写操作仍拒绝，抛 `VFS_PERMISSION_DENIED`）。
   - **前缀路由规则**：最长前缀匹配（`prefix === ""` 为根兜底挂载）；挂载表初始化时校验禁止重复 prefix、禁止父目录被无前缀冲突歧义覆盖；列举父目录时自动合成子挂载点的虚拟目录节点（非 `hidden` 挂载点在父级 `list` 中自动呈现为 `kind: 'directory'`）。

#### 5.2.5 显式晋升（`promote`）与权限策略（`AccessPolicy`）
- **核心设计**：允许某挂载点或某叠加层配置为 **`readonly: true, promoteTarget: true`**（例如团队 `shared` 层：常规 `Write/Edit` 不可直接落盘，避免 Agent 误写或被提示词诱导直接发布，必须显式调用 `Promote` 才允许受控晋升）。
- `vfs.promote(ctx, input)`：
  - 输入：`{ source: { filePath?: string; fileId?: string }, targetPath: string, targetLayerId?: string, expectedTargetEtag?: string | null, deleteSource?: boolean, maxBytes?: number }`
  - 执行顺序：校验源可读 + 读取源字节与 `sourceEtag` → 解析目标挂载/层并校验 `promoteTarget !== false`（且对 `Policy` 校验 `operation: 'promote'`）→ 校验目标路径不落在 `hidden` 草稿层 → 带 `expectedTargetEtag` CAS 原子写入目标 → 若 `deleteSource: true`，使用 `sourceEtag` 执行 CAS 删除源文件（若源已变更则跳过删除并在回执中标记 `sourceDeleted: false`）。
- **默认 `AccessPolicy` 接口**：
  - `check(input: { ctx: AccessContext; operation: 'read' | 'list' | 'write' | 'delete' | 'promote'; logicalPath: string; mountId: string; layerId?: string; entry?: ProviderEntry }): { allowed: true } | { allowed: false; reason: string; hint?: string }`
  - 支持用户组合自定义 Policy（例如实现只读白名单、路径黑名单、或与外部权限系统对接）。

#### 5.2.6 开箱即用预设（`createAgentWorkspaceVfs`）
为 80% 常见 Agent Harness 场景提供一行组装工厂，将多本地目录拼装成经典的“三层空间 + 只读扩展目录”视图：

```ts
const vfs = createAgentWorkspaceVfs({
  privateSalt: process.env.VFS_PRIVATE_SALT!,
  scratch: { rootDir: '/data/.session-scratch', quotas: { maxTotalBytes: 256 * 1024 * 1024, maxFiles: 1000, maxSingleFileBytes: 50 * 1024 * 1024 } },
  privateLayer: { rootDir: '/data/private', scopeBy: 'actor-scope' },
  sharedLayer: { rootDir: '/data/shared', writable: false, allowPromote: true },
  extraMounts: [
    { prefix: 'skills', provider: new LocalDirProvider({ id: 'skills', rootDir: '/opt/skills', readonly: true }), readonly: true },
  ],
});
```

#### 5.2.7 统一结构化错误（`VfsError`）
固定错误码集合，保证工具层、沙箱层、MCP 层与调用方能做确定性判断：
- `VFS_INVALID_PATH` / `VFS_PATH_ESCAPE` / `VFS_SYMLINK_FORBIDDEN`
- `VFS_NOT_FOUND` / `VFS_ALREADY_EXISTS` / `VFS_IS_DIRECTORY` / `VFS_NOT_A_DIRECTORY`
- `VFS_ETAG_CONFLICT` / `VFS_READONLY` / `VFS_PERMISSION_DENIED`
- `VFS_QUOTA_EXCEEDED` / `VFS_FILE_TOO_LARGE` / `VFS_PATH_AMBIGUOUS`
- `VFS_VIEW_BUSY` / `VFS_LEASE_EXPIRED` / `VFS_CONTENT_CHANGED`
- `VFS_UNSUPPORTED_OPERATION`

每条 `VfsError` 包含 `{ code, message, retryable, hint?, details? }`，且硬性保证 **`message` 与 `hint` 绝不包含宿主物理绝对路径**。

---

### 5.3 `@agentvfs/provider-fs` 本地多目录与内存 Provider

1. **`LocalDirProvider`**：
   - 将任意宿主本地目录映射为标准 `VfsProvider`。
   - **安全防线**：
     - 构造时验证 `rootDir` 存在且非符号链接并固化 `realRoot = realpath(rootDir)`；
     - 所有读写按逻辑段逐段 `lstat`，遇到任何符号链接直接抛 `VFS_SYMLINK_FORBIDDEN`；
     - 读文件使用 `open(..., O_RDONLY | O_NOFOLLOW)` + `fh.stat()` 二次校验常规文件与大小上限；
     - 写文件采用同目录临时文件 `.<name>.agentvfs-<uuid>.tmp`（`O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`, `0o600`）→ `writeFile` → `sync` → 再次校验目标非符号链接/目录 → 原子 `rename`；
     - `etag` 默认为 `sha256:<hex>`，CAS 写入在进程内 per-path mutex 保护下读取当前 `etag` 对比（并支持外部注入 `lockProvider` 扩展跨进程锁）。
   - **MIME 与文本识别**：内置魔数嗅探（PNG/JPEG/WebP/GIF/PDF/ZIP）+ 扩展名映射 + UTF-8 8KiB 抽样校验（含 NUL 字节检测）。
2. **`ScopedLocalDirProvider`**：
   - 基于 `AccessContext` 确定性派生隔离物理子目录：
     - `scopeBy: 'actor'` → `<root>/<hmac(workspaceId:actorId)>`
     - `scopeBy: 'actor-scope'` → `<root>/<hmac(workspaceId:actorId)>/<safeScopeKey(scopeId ?? '_default')>`
     - `scopeBy: 'root-session'` → `<root>/<hmac(workspaceId)>/<hmac(rootSessionId ?? sessionId)>`
     - `scopeBy: 'tenant'` → `<root>/<hmac(tenantId ?? workspaceId)>`
     - 或自定义 `(ctx: AccessContext) => string[]`（对输出每段做安全标识符校验）。
   - 支持 **配额治理**（`maxTotalBytes`, `maxFiles`, `maxSingleFileBytes`）、**元数据 `meta.json`**（记录 `createdAt`、`lastAccessedAt`、`closedAt`）、**作用域克隆 `cloneScope(fromCtx, toCtx)`**（用于会话 Fork）与 **TTL 垃圾回收 `gcExpiredScopes({ idleTtlMs, closedTtlMs })`**。
   - 对同 owner 跨 `scopeId` 显式 `grants`：支持按 `stableId` 精准读取对应物理子目录（只读），避免扫描全盘。
3. **`MemoryProvider`**：
   - 纯内存 Map 实现完整 `VfsProvider` 契约（含 `etag` CAS、配额、二进制、只读模式），供虚拟文件注入、示例演示与单元测试使用。

---

### 5.4 `@agentvfs/sandbox` 沙箱视图投影协议

用于打通“异构隔离逻辑 VFS”与“POSIX 代码执行沙箱（本地子进程 / Docker / K8s Pod）”之间的安全读写闭环。

#### 5.4.1 `LeaseStore` SPI
```ts
export interface ViewLeaseRecord {
  viewId: string;
  workspaceId: string;
  identityHash: string;
  generation: string;
  lease: string;
  mode: 'split-ro-work' | 'single-work';
  manifest: ViewManifestEntry[];
  scratchPrefixes: string[];
  released: boolean;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
}

export interface LeaseStore {
  withViewLock<T>(viewId: string, fn: () => Promise<T>): Promise<T>;
  get(viewId: string): Promise<ViewLeaseRecord | null>;
  upsert(record: ViewLeaseRecord): Promise<void>;
  release(viewId: string, identityHash: string, lease: string): Promise<boolean>;
  listExpired(cutoffIso: string, limit: number): Promise<ViewLeaseRecord[]>;
  deleteMany(viewIds: string[]): Promise<void>;
}
```
V1 内置 `MemoryLeaseStore` 与 `FileLeaseStore`（原子落盘 + 本地锁文件，重启不丢租约）；生产多 Pod 环境可直接注入 Postgres / Redis 实现。

#### 5.4.2 核心生命周期（`SandboxViewManager`）

1. **`prepareView(ctx, options)`**：
   - **参数**：
     - `fileIds?: string[]` / `paths?: string[]`（可选显式文件子集；缺省物化当前 `ctx` 所有非 `hidden` 可见文件）
     - `scratchPrefixes?: string[]`（如 `['.session']`，自动物化进 `workDir` 并在提交阶段支持独立增量同步）
     - `mode?: 'split-ro-work' | 'single-work'`（默认 `'split-ro-work'`）
     - `maxFiles?: number`（默认 `512`）、`maxBytes?: number`（默认 `128 MiB`）、`leaseTtlMs?: number`（默认 `3600_000`）
     - `reuseReleasedGeneration?: boolean`（默认 `true`，兼容 Warm 容器只读 `subPath` 挂载复用目录 inode）
   - **流程**：
     1. 收集并校验所有待物化条目（路径去重；同名冲突抛 `VFS_PATH_AMBIGUOUS`；总量/文件数超限抛 `VFS_QUOTA_EXCEEDED`）；
     2. 计算 `identityHash = sha256([workspaceId, tenantId, principal.kind, principal.id, scopeId, rootSessionId, sorted(grants)])` 与 `viewId = sha256([identityHash, manifestDigest, scratchPrefixes])`；
     3. 在 `staging` 临时目录并发（上限 16）安全物化文件字节；
     4. 获取 `viewId` 锁：若存在未释放且未过期的活跃租约，抛 `VFS_VIEW_BUSY`；
     5. **Generation 轮转决策**：
        - 若上次记录存在且 `released === true` 且 `reuseReleasedGeneration === true`：复用旧 `generation`，清空其内部内容后将 staging 内容移入（保持外层目录 inode 不变，防 Warm Pod NFS stale mount）；
        - 否则（首次创建，或上次租约异常过期未 release）：生成全新 `generation = randomUUID()` 并原子 `rename(staging, viewParent/generation)`，使迟到的旧沙箱写入彻底隔离在旧 generation 目录内；
     6. 写入新 `lease = randomUUID()` 与 `expiresAt`，返回 `MaterializedView`：
        - `split-ro-work` 模式：`sourceDir = <viewRoot>/source`（供调用方以 RO 挂载到容器 `/workspace/source`）、`workDir = <viewRoot>/work`（含正式文件副本 + `scratchPrefixes` 初始内容，供调用方挂为可写 `/workspace/work`）；
        - `single-work` 模式：`sourceDir = <viewRoot>/work`、`workDir = <viewRoot>/work`。
2. **`diffView(ctx, viewId, lease)`**：
   - 验证租约与 `identityHash`，安全遍历 `workDir`（跳过临时文件，记录 `skippedSymlinks` 与 `skippedQuota` 而不中断全局），对照 `manifest` 返回结构化差量：`{ formal: { created, modified, deleted }, scratch: { created, modified, deleted }, skippedSymlinks, skippedQuota }`。
3. **`commitView(ctx, options)`**：
   - **参数**：`{ viewId, lease, paths: string[], syncScratch?: boolean, commandExitCode?: number, retainOnFailure?: boolean, maxSingleFileBytes?: number, maxTotalBytes?: number }`
   - **安全与权限重检**：校验 `identityHash`、`lease` 未过期，并对 `manifest` 中涉及文件实时调用 `vfs.resolveById` 重检权限（防止租约期间权限已被撤销）。
   - **两通道处理**：
     - **通道 A：Scratch 自动增量同步（如 `.session/`）**：当 `syncScratch !== false` 时，无论 `commandExitCode === 0` 还是非 0（`retainOnFailure` 语义），都将 `workDir/<scratchPrefix>` 下的增、删、改增量回写至对应挂载点：
       - 删除保护：仅当持久层当前 `sha256 === baseline.sha256` 时才删除，防止并发运行的另一任务刚写入的新文件被误删（记录进 `scratchReport.skippedConcurrentDeletes`）；
       - 增改保护：逐文件检查配额，超限记录 `scratchReport.skippedQuota` 并跳过，不影响其余草稿留存。
     - **通道 B：正式文件原子校验写回（`paths`）**：
       - 若 `paths` 中混入任意 `scratchPrefixes` 路径，直接抛 `VFS_INVALID_PATH`（阻止草稿误提交正式库）；
       - 若 `commandExitCode !== undefined && commandExitCode !== 0 && paths.length > 0`，拒绝正式路径提交（防失败脚本产出污染正式文件）；
       - **阶段 1（全量预检与字节冻结）**：对 `paths` 排序去重，逐个以 `O_RDONLY | O_NOFOLLOW` 打开，校验 `isFile() && nlink === 1`、单文件与总量上限、读前后 `stat.size & mtimeMs` 一致（防 TOCTOU）；若命中 `baseline` 且 `baseline.readonly === true` 抛 `VFS_READONLY`；实时查询底层 `etag`，若 `currentEtag !== baseline.etag` 抛 `VFS_ETAG_CONFLICT`。任一校验失败直接中止，零副作用！
       - **阶段 2（回写提交）**：全部通过后，将冻结字节按基线 `etag`（新文件 `expectedEtag: null`）提交回 `vfs`，生成 `CommitReceipt`。
4. **`releaseView(ctx, viewId, lease)`**：幂等释放租约（仅匹配 `identityHash + lease`）。
5. **`gcViews(options)`**：有界清理 `expiresAt < now - graceMs` 的过期视图记录与磁盘孤儿目录（跳过持有活跃租约或仍在锁内的目录）。

---

### 5.5 `@agentvfs/tools` 工具层与框架适配器

提供 8 个面向 LLM 上下文工程的一等工具：

| 工具名 | 关键参数 | 核心行为与保护机制 |
| --- | --- | --- |
| `LS` | `path?`, `limit?`, `cursor?` | 列出目录项；根目录自动跳过 `hidden` 挂载点（如 `.session`），显式传 `path=".session"` 可见；支持分页游标 |
| `Read` | `file_path` \| `file_id`（互斥）, `offset?`, `limit?`, `metadata_only?`, `if_version?` | 1-based 行号分页（默认 2000 行 + 字节预算截断）；`if_version === etag` 返回 `kind: 'unchanged'` 省 Token；自动区分 `text` / `image`（支持 `imageTransform` 钩子）/ `binary` |
| `Write` | `file_path` \| `file_id`, `content`, `etag: string \| null` | 强制 `etag` 契约：新建必须显式传 `null`，覆盖必须先 `Read` 拿到准确 `etag` |
| `Edit` | `file_path` \| `file_id`, `etag`, `old_string`, `new_string`, `replace_all?` | 精确子串替换，默认唯一匹配保护（命中多处报错引导加上下文或 `replace_all: true`）+ `etag` CAS |
| `MultiEdit` | `file_path` \| `file_id`, `etag`, `edits: Array<...>` | 单次 `etag` CAS 下按顺序原子应用多处编辑，任一失败整次不落盘 |
| `Glob` | `pattern`, `path?`, `limit?`, `cursor?` | 按 glob 匹配可见文件，默认跳过 `hidden` 挂载点，显式指向 `.session` 时搜索草稿层 |
| `Grep` | `pattern`, `path?`, `glob?`, `case_sensitive?`, `limit?`, `cursor?` | 正则内容检索；内置单文件上限（4 MiB）、总扫描字节预算（32 MiB）、自动跳过二进制文件并返回 `skipped` 列表 |
| `Promote` | `source_path` \| `source_file_id`, `target_path`, `target_layer_id?`, `expected_target_etag?`, `delete_source?` | 将 `.session/...` 或私有层文本/二进制文件显式晋升至目标层/目录，带 CAS 校验与可选安全删源 |

**框架适配策略（零重依赖）**：
- `createVfsToolset(vfs, resolveContext, options?)` 返回标准描述符 `{ name, description, inputSchema (Zod), jsonSchema (JSON Schema Draft-07), execute(args, meta?) }`。
- 薄导出辅助函数：
  - `toVercelAiTools(toolset)`：返回 `Record<string, { description, parameters, execute }>`，直接传入 Vercel AI SDK `generateText / streamText({ tools })`；
  - `toMastraTools(toolset)`：返回符合 Mastra Tool 形态的对象数组（`id`, `description`, `inputSchema`, `execute`）；
  - `toPiTools(toolset)`：返回符合 `pi-coding-agent` / `EvoCrew` 的工具形态；
  - `toOpenAiToolDefinitions(toolset)` + `dispatchToolCall(toolset, name, rawArgs)`：用于任意原生 OpenAI / Anthropic / 自定义 Agent Loop。
- 所有工具错误均经 `formatToolError(err)` 清洗为结构化文本/JSON，带可操作修复建议，绝不泄露物理路径。

---

### 5.6 `@agentvfs/mcp` 薄 MCP Server

- **传输方式**：支持 `stdio`（面向 Claude Code / Cursor / 本地 Python Agent）和 `Streamable HTTP`（面向远程或多进程 Agent）。
- **工具暴露**：直接复用 `createVfsToolset` 注册上述 8 个工具，另可选通过配置开关暴露只读 MCP Resources（`vfs://<logicalPath>`）。
- **安全边界**：`AccessContext` 绝不从 MCP 工具入参读取——`stdio` 模式在启动时通过配置文件/环境变量静态绑定；HTTP 模式由用户提供的 `authenticateRequest(req) => AccessContext` 钩子解析可信身份（未提供鉴权钩子时仅允许绑定本地回环或显式单租户模式）。
- **CLI 入口**：提供 `agentvfs-mcp` 命令，支持传入简单 JSON 配置文件（声明多个本地挂载目录、叠加层与只读标记），让用户 30 秒把多个本地目录合并挂载给 Claude Code / LangGraph 试用。

---

### 5.7 开源定位、多源异构路线图与文档体系

- **公开定位标语**：*"Plan 9 / OverlayFS for AI Agent Harnesses — unified, multi-source, sandbox-safe virtual filesystem with per-actor/session isolation."*
- **诚实透明的生态矩阵（放进 README）**：
  - **V1 Ready**：`LocalDirProvider`（多本地目录拼接）、`ScopedLocalDirProvider`（HMAC 隔离 + 配额 + TTL GC）、`MemoryProvider`、`OverlayMount`、`SandboxViewManager`（物化/租约/CAS 回写）、8 个 Agent 工具 + 框架适配器 + MCP Server。
  - **Planned Providers（基于已稳定的 `VfsProvider` SPI）**：`@agentvfs/provider-s3`（S3 / R2 / MinIO / OSS）、`@agentvfs/provider-postgres`（DB Blob + 分布式租约）、`@agentvfs/provider-git`（分支只读/PR 视图）、`@agentvfs/provider-http`（远程 API 只读虚拟挂载）、独立 `@agentvfs/server`（多 Pod HTTP VFS 控制面）。
- **4 个完整可运行示例（`examples/`）**：
  1. `01-multi-dir-overlay`：将团队共享目录 + 按用户隔离的私有目录 + 隐藏 `.session/` 草稿目录 + 只读 `skills/` 拼成一棵树，演示隔离、Overlay 遮蔽与 `Promote`。
  2. `02-sandbox-projection`：在受控子进程执行 Python/Node 脚本，演示 `prepareView → 执行 → 非 0 退出仍留存 .session/ → 修复后 CAS commitView → releaseView` 全闭环。
  3. `03-custom-virtual-provider`：约 80 行实现一个只读虚拟异构 Provider（把结构化 JSON/API 数据集挂载为 `/sources/kb/*.md`），直接证明 `VfsProvider` SPI 的多源异构扩展能力。
  4. `04-mcp-server`：基于 JSON 配置一键拉起 `stdio` MCP Server。

---

## 6. 关键架构决策记录（ADR 摘要）

### 6.1 核心架构选择
- 项目名称与包组织：`agentvfs` 伞包 + `@agentvfs/*` 分层 Monorepo（`core` / `provider-fs` / `sandbox` / `tools` / `mcp`）。
- V1 核心能力：统一逻辑树（多本地目录融合 + HMAC 目录隔离 + Overlay）+ 沙箱视图投影完整闭环 + 薄框架适配器 + 薄 MCP Server + 面向多源异构后端的 `VfsProvider` SPI。

### 6.2 默认工程策略
1. **技术栈与依赖**：TypeScript Strict ESM + Node `>=22` + Vitest + npm workspaces；`core` / `provider-fs` / `sandbox` 保持零第三方运行时依赖。
2. **默认 Overlay 写策略**：默认 `'edit-in-place-or-upper'`，且允许共享层配置 `readonly: true, promoteTarget: true`（常规写禁止、仅 `Promote` 可显式发布）；同时支持切换 `'copy-on-write'` 与 `'upper-only'`。
3. **沙箱视图双模式**：默认 `'split-ro-work'`（`source/` RO + `work/` RW），兼容 `'single-work'` 轻量本地模式；默认上限 512 文件 / 128 MiB / 3600s 租约。
4. **顶层伞包 `agentvfs`**：方便单包 `npm install agentvfs` 试用，同时保留 `@agentvfs/*` 分包按需引用。
5. **MCP Server 形态**：同时支持 `stdio`（带 JSON 配置 CLI）与 `Streamable HTTP`（带宿主鉴权钩子），默认不把身份字段暴露给模型。
