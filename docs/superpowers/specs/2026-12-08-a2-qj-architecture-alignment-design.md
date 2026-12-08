# A2：QJ 架构对齐（A2.0 快速对齐 + A2.1 运行时对齐）

- 日期：2026-12-08
- 状态：设计稿，待 builder 审查与用户批准
- 范围：把 CaseLoop 从「Cloudflare-only + action RPC + 单客户端」对齐到 QueryJudge 已验证的「core HTTP + 多 runtime + 共享客户端」架构；包含 A2.0 账号/数据/客户端快速补齐与 A2.1 core HTTP、Node server、Docker、CLI。
- 参考：
  - QueryJudge `docs/superpowers/specs/2026-12-05-cloudflare-decoupling-design.md`
  - QueryJudge `packages/core`、`packages/server`、`packages/api-client`、`packages/cli`、`packages/mcp`
  - CaseLoop `docs/superpowers/specs/2026-12-07-a1-core-extraction-design.md`
  - CaseLoop A1 走查：`docs/2026-12-07-a1-core-extraction-walkthrough.md`

## 1. 意图与为什么

A1 已经把 CaseLoop 的平台无关层抽到 `packages/core`：schema/迁移、domain、actions、队列消费者、cron、security、session/token 原语。A1 明确把 Hono routes/middleware、`packages/server` 和 Postgres 留给了后续阶段（A2/A5）。现在 M6 已完成，A1 的兼容 shim 仍在 worker，HTTP 层仍与 D1/KV/Queues/AI 绑定，CaseLoop 只能部署在 Cloudflare。

QJ 已经走完同类迁移，并验证了以下结构：

- `core` 持有领域逻辑、Hono app/routes/middleware、schema/迁移与端口定义，零 Cloudflare 依赖。
- `worker` 只是 Cloudflare 适配器；`server` 是 Node 22 自部署运行时（better-sqlite3、进程内队列、调度器、静态托管、Docker）。
- REST API 是唯一功能真源；`/v1` 是正式路径，`/api` 是冻结别名。
- `api-client` 是 CLI/MCP 共用的类型化 HTTP 客户端；客户端不 import core/server/worker。
- 账号、审计、导出、看板等数据能力在同一套领域模型上实现。

CaseLoop 目前只完成了其中一部分：UI token/主题与 A1 的 core 领域层。继续在 worker 里加路由和运行时分支，会让 A1 的端口边界重新退化，也让自部署路径越来越远。A2 的目标是把 QJ 已经成熟的那几层搬过来，而不是复制 QJ 的产品模型。

### 为什么现在做

1. **A1 的 shim 是临时结构**：每个新功能都会继续落在 worker，延迟 A2 只会让迁移面更大。
2. **自部署是目标用户的实际需求**：搜索团队的真实 query、商品和评分数据通常不能出内网；只支持 Cloudflare 会限制采用。
3. **客户端分层已经开始重复**：MCP 直接实现 transport/meta/dispatch，Web 另有一套 action client；再不加共享客户端，CLI 会成为第三套。
4. **QJ 的模式已经验证**：端口-适配器、Node/Docker、`/v1`、api-client/CLI 都有现成实现和测试，可以按 CaseLoop 的领域适配，不需要重新设计。

## 2. 现状（A1 之后）

### 2.1 已经对齐的部分

| 能力 | CaseLoop 现状 | 与 QJ 的关系 |
| --- | --- | --- |
| 数据库端口 | `Database = QueryDb & unitOfWork/runSql/allSql` | 直接沿用 QJ 的端口形状 |
| 迁移 | `packages/core/drizzle`，A1 迁入 | 同一套 SQLite 迁移，Node 可复用 |
| 命令层 | `defineAction` + `dispatchAction`，49 个动作 | CaseLoop 的差异化设计，保留 |
| 队列消费者 | enrich/patrol/attribution/regression 四类 | 领域逻辑已在 core |
| Cron 业务 | 快照保留、巡检 dispatcher | 领域逻辑已在 core |
| 账号 | 租户、成员、邀请、重置、禁用、最后管理员、token 上限、审计 | 与 QJ 基本同级；少少量硬化项 |
| 安全 | AES-GCM 凭据、Bearer token hash、scopes/trust | 已本地化，且比 QJ 多了 scopes/trust |
| 会话 | `SessionStore` 端口 + KV 实现 | 端口已对齐；Node 实现缺失 |
| UI | QJ 同源 tokens/theme + 本地 plain CSS 组件 | 视觉已对齐；不引入 Element Plus |
| MCP | 从 action registry 生成工具 | 可用，但直接实现 transport |

### 2.2 主要缺口

1. **HTTP 层仍在 worker**：`packages/worker/src/routes/*`、`middleware/*`、`validation.ts` 直接读 `c.env.DB` / `c.env.SESSIONS`，core 无法在 Node 下复用完整 API。
2. **只有 Cloudflare runtime**：没有 `packages/server`，没有 Docker，没有进程内队列/调度器；`wrangler dev` 是唯一本地运行方式。
3. **客户端没有共享层**：`packages/mcp` 自己实现 HTTP；没有 `api-client`，没有 CLI；Web 只走 `/api/actions`。
4. **API 未版本化**：只有 `/api`；没有 `/v1` 正式路径，未来破坏性变更没有兼容策略。
5. **账号小口**：注册密码只要求 1 位；`member.update`（改名）缺失；`token.list` 对普通 member 暴露全租户 token 元数据，`token.revoke` 也没有按用户收窄。
6. **数据可见性不足**：没有 `case.summary`、首页看板、case 导出、patrol run 历史页。
7. **工程门禁不足**：没有 core/client boundary check；CI 没有 typecheck、MCP build、wrangler 迁移检查。
8. **A1 兼容 shim 仍在**：`packages/worker/src/actions/*`、`domain/*`、`connector/*`、`crypto/*`、`audit/*`、`auth/*`、`consumer/*`、`cron/*`、`db/schema|errors` 等。

### 2.3 不应照搬的 QJ 部分

- **项目（project）级 IA 与项目级角色**：QJ 的核心实体是 project；CaseLoop 是单团队租户模型，case/巡检/连接器都是租户级。引入 project 会改变所有表、权限和 UI，且不是当前需求。
- **REST 资源路由**：QJ 的 `/projects/:id/rounds` 等资源路由适合它的领域；CaseLoop 的动作 RPC 是 Agent 对等性的结构保证，保留。
- **Element Plus 组件体系**：CaseLoop 已明确使用本地 plain CSS 组件（见 `docs/2026-12-08-ui-localization-and-security.md`），不引入 Element Plus。
- **Postgres**：QJ 的 P5/A5 是独立项目；A2 只做 SQLite 自部署，PG 单列。
- **Demo/landing**：不在 A2。

## 3. 目标 / 非目标 / 反目标

### 目标

1. `packages/core` 拥有完整的 Hono app、routes、middleware、validation；`packages/worker` 只保留 Cloudflare 适配器与入口。
2. 新增 `packages/server`：Node 22 + better-sqlite3 + 持久化进程内队列 + 调度器 + 静态托管；Docker 一条命令启动。
3. 新增 `packages/api-client`：零运行时依赖、类型化 action 客户端；`packages/mcp` 改为基于它；新增 `packages/cli` MVP。
4. `/v1` 成为正式 API 前缀，`/api` 保持冻结别名；Web 继续走 `/api`，api-client/MCP/CLI 默认 `/v1`。
5. 补账号硬化：注册密码策略、`member.update`、token 列表/吊销按用户收窄。
6. 补数据可见性：`case.summary`、首页看板、`case.export` CSV、`patrolRun.list` + 巡检 run 历史。
7. 加工程门禁：core boundary、client boundary、CI typecheck/build/migration check；删除 A1 shim。
8. Cloudflare 路径行为不变，所有既有测试保持绿色。

### 非目标

- Postgres（A5 独立项目）。
- 项目（project）实体、项目级角色、项目级 IA。
- 把 action RPC 改写成 REST 资源路由。
- Element Plus / QJ 组件库迁移。
- 外部指标拉取（QJ/TL，另见 `docs/2026-12-08-external-metrics-pull-design.md`）。
- case assign/note/update、协作评论、通知（原 M7 协作计划，后续另排）。
- SSO/LDAP、多进程 worker 集群、Kubernetes/Helm。
- 异步大导出（R2/对象存储）；A2 只做同步 CSV，上限 5000 行。
- D1 → SQLite 数据迁移工具；Node 自部署从空库开始，与 QJ 的取舍一致。
- Demo/landing/演示数据。

### 反目标（出现即失败）

- core 里出现 `@cloudflare/*`、`c.env.`、`drizzle-orm/d1`、`db.batch(` 或直接读 D1/KV 绑定。
- 客户端（api-client/cli/mcp）import `@caseloop/core`、`@caseloop/worker`、`@caseloop/web` 或 `@cloudflare/*`。
- worker 仍是「主产品」：HTTP 路由/业务逻辑继续留在 worker，Node 只是二等路径。
- Node server 在进程崩溃时丢失已接受的队列消息（必须有持久化队列）。
- `/api` 既有路径、错误信封、action 名称/输入形状、MCP 工具名发生变化。
- Node server 在 `COOKIE_SECURE` 默认值或 `CREDENTIAL_KEY` 缺失时降级为不安全行为。
- 两套路由/两套 action 逻辑并行维护。

## 4. 方案取舍

### 方案 A：QJ 式端口-适配器 + core HTTP + Node/Docker（选定）

- `core` 拥有 Hono app 与全部业务路由；`worker` 和 `server` 各自实现 `CoreServices`。
- 复用 A1 的 `Database`/`SessionStore`/`PasswordHasher`/`JobQueue` 端口，新增 `CoreServices` 装配。
- 保持 action RPC 作为领域契约，不重写 REST 资源路由。

优点：与 QJ 已验证结构一致；Cloudflare 与 Node 共用一套路由/中间件；客户端只依赖 HTTP；A1 的端口投资继续生效。
代价：core 新增 Hono 依赖；路由从 worker 迁出需要一次机械重构；Node 运行时需要持久化队列与调度器。

### 方案 B：只加 Node server，路由留在 worker（否决）

Node server 无法复用 worker 的 `Env`/D1/KV/Queues 绑定；要么复制一份路由（双份维护），要么把 CF 绑定硬塞进 Node。违背「REST 是唯一功能真源」。

### 方案 C：保持 CF-only，只补账号/数据功能（否决）

改动小，但解决不了数据主权与自部署；A1 的端口边界会继续被 worker 路由侵蚀。用户已明确要搬 QJ 的 runtime 架构。

### 方案 D：Postgres-first（否决）

PG 是 QJ P5 的独立项目，需要方言覆盖层、PG 迁移、序列化事务重试和独立测试矩阵。A2 先做 SQLite 已能满足单团队自部署；PG 留 A5。

## 5. 目标结构

```
packages/core/src/
  runtime/
    app.ts                 # createApp(buildServices)，挂 /v1 + /api
    context.ts             # withServices / services(c) / dbFor(c) / AppEnv
    services.ts            # CoreConfig / CoreServices / SessionStore / PasswordHasher / JobQueue / AiRunner
  middleware/
    auth.ts                # requireAuth / requireSession / requireRole / cookie helpers
    tenant.ts              # tenantScope
  routes/
    actions.ts             # /actions/meta + /actions/:name
    auth.ts                # /auth + /setup
    audit.ts               # /audit-logs
    webhooks.ts            # /webhooks/report
  validation.ts            # zValidator（统一错误信封）
  ...                      # A1 已有领域层

packages/worker/src/
  index.ts                 # fetch / scheduled / queue 入口；调用 createApp
  env.ts
  adapters/cloudflare/
    db.ts                  # D1 -> Database
    passwords.ts           # argon2 WASM
    services.ts            # Env -> CoreServices
  (无 routes/middleware；A1 shim 全部删除)

packages/server/
  src/
    index.ts               # bin 入口：loadConfig -> startServer
    config.ts              # PORT/HOST/DATABASE_PATH/MIGRATIONS_DIR/STATIC_DIR/CREDENTIAL_KEY/COOKIE_SECURE/QUEUE_CONCURRENCY
    db/sqlite.ts           # better-sqlite3 + Database port + migrator
    adapters/
      passwords.ts         # argon2-wasm-edge（Node WASM 加载）
      sessions.ts          # SQLite session 表
      queue.ts             # 持久化进程内队列
      scheduler.ts         # cron 解析/定时器
    http/app.ts            # core app + serve-static + SPA fallback
    runtime/
      bootstrap.ts         # startServer / close / 信号处理
      services.ts          # CoreServices 装配
  test/                    # config/db/passwords/sessions/queue/scheduler/http/bootstrap

packages/api-client/src/
  index.ts
  transport.ts             # createClient / buildUrl / ApiError / token redaction
  types.ts                 # ClientOptions / action DTOs / resource methods

packages/cli/src/
  index.ts                 # bin: cl
  args.ts
  config.ts                # ~/.config/caseloop/config.json + env
  commands/               # config/case/patrol/regression/export

packages/mcp/              # 改为基于 api-client，工具名/行为不变
packages/web/              # 继续走 /api；不引入 api-client
Dockerfile
.dockerignore
```

## 6. A2.0 快速对齐（约 1 周）

A2.0 不改变 runtime，只补 QJ 已成熟、且与 runtime 解耦的能力。目标是让 A2.1 的迁移面更小、收益更早出现。

### 6.1 工程门禁

新增：

- `packages/core/scripts/check-boundary.mjs`（QJ 脚本适配）：
  - 禁止 `@cloudflare/`、`c.env.`、`db.batch(`、`.run(sql`、`drizzle-orm/d1`。
  - `unixepoch()` 只允许出现在 `src/db/schema.ts`（A5 前过渡；A5 改为应用层时间戳）。
- `scripts/check-client-boundary.mjs`：
  - 扫描 `packages/{api-client,cli,mcp}/src/**/*.ts`。
  - 禁止 `@caseloop/core`、`@caseloop/worker`、`@caseloop/web`、`@cloudflare/*`。
  - 允许 `@caseloop/api-client`。
  - 同时扫描三个 package.json 的 dependencies/devDependencies/peerDependencies。
- CI（`.github/workflows/ci.yml`）增加：
  - `pnpm --filter @caseloop/core check:boundary`
  - `pnpm check:client-boundary`
  - `pnpm --filter @caseloop/core exec tsc --noEmit`
  - `pnpm --filter worker exec tsc --noEmit`
  - `pnpm --filter @caseloop/api-client build`
  - `pnpm --filter ./packages/cli build`（A2.1 起）
  - `pnpm --filter ./packages/mcp build`
  - `pnpm --filter worker exec wrangler d1 migrations list DB --local`
- Node 版本：CI 从 20 升到 22（QJ 的 Node server 要求 Node 22；A2.0 先升 CI，A2.1 在 package.json engines 标注 `>=22`）。本地 `.nvmrc` 同步。

### 6.2 账号硬化

1. **注册密码策略**：`registerSchema.password` 改为 `min(8).max(128)`；登录仍 `min(1)`，避免存量短密码用户无法登录。`member.invite`/`resetPassword` 生成的 12 位初始密码不受影响。
2. **`member.update`**（tenant_admin）：
   - 输入 `{ id, name? }`，至少一个字段；只允许改名字，不复用 `member.disable` 的状态语义。
   - 校验目标属于当前租户；跨租户/不存在统一 404；审计 `entity: "user"`。
   - Web MembersPage 增加行内改名/编辑弹窗（仅 admin）。
3. **token 按用户收窄**：
   - `token.list` 输入增加 `{ all?: boolean }`；默认只返回 `userId = actor.userId` 的 token；`all: true` 仅 `tenant_admin` 生效（非 admin 传 `all` 也只返回自己的）。
   - `TokenSummary` 增加 owner 字段：`userId: string`，以及 admin all 视图需要的 `userName: string | null`、`userEmail: string | null`（通过 `users` 左连接）。own 视图也返回这些字段，前端只在 all 视图显示「所属成员」列。
   - `token.revoke`：非 admin 只能吊销自己的 token；admin 可吊销租户内任意 token。跨租户/他人 token（非 admin）统一 404。
   - 保留 `sessionOnly`：Bearer token 不能管理 token。
   - Web TokensPage：导航与路由从 `tenant_admin` 放开到 `tenant_admin` + `member`（`viewer` 仍不可见；与「访问令牌」页现有的创建权限一致）。默认显示自己的 token；admin 增加「全部成员」开关，切到 all 时显示 owner 列。普通 member 不再看到他人 token。
   - 这是安全修复，允许破坏「member 能看到全租户 token」的旧行为。
4. **`COOKIE_SECURE` 配置**：放到 A2.1 的 core HTTP 迁移中实现（cookie helper 随 middleware 迁入 core；`CoreConfig.secureCookies` 默认 true，只有字面 `"false"` 关闭）。A2.0 不改 worker cookie 行为。

### 6.3 API client + `/v1` + MCP

**`packages/api-client`（新）**

- 包名 `@caseloop/api-client`，private，零运行时依赖，纯 `fetch`。
- `createClient(options)`：
  ```ts
  interface ClientOptions {
    baseUrl: string;
    token: string;
    apiPrefix?: string; // default "/v1"
    timeoutMs?: number; // default 10_000
    fetch?: typeof fetch;
  }
  ```
- 核心方法：
  - `request<T>(action: string, input?: unknown, opts?): Promise<T>` → `POST {prefix}/actions/{action}`。
  - `meta(): Promise<ActionMeta[]>` → `GET {prefix}/actions/meta`。
  - `case.list/get/create/transition/summary/export` 类型化封装。
  - `patrolTask.run`、`patrolRun.list`、`regression.run/list`、`attribution.run/list` 等常用封装。
  - 未封装的动作仍可通过 `request` 调用。
- `ApiError`：`{ status, code, issues? }`；错误响应沿用现有 `{ error, issues? }` 信封。
- token 脱敏：transport 错误消息中出现 token 时替换为 `<redacted>`。
- 测试：URL/prefix 拼接、成功/401/404/非法 JSON、超时、token 不泄漏、meta/action 调用。

**`/v1` 正式前缀**

- core 的 `createApp` 把同一个 API app 挂到 `/v1` 和 `/api`；`/api` 行为完全不变（冻结别名）。
- Web 继续使用 `/api`；api-client/MCP/CLI 默认 `/v1`。
- worker 的 `fetch` 入口同时把 `/api/*` 和 `/v1/*` 交给 Hono；其余交给 ASSETS。
- Node server 的 SPA fallback 同时排除 `/api` 和 `/v1`，未知 API 路径保持 JSON 404。
- `/v1` 是 A2.0 的增量；不做旧 `/api` 移除。

**MCP 改造**

- `packages/mcp` 的 `client.ts` 改为 re-export/使用 `@caseloop/api-client`；`config.ts` 保留 `CASELOOP_BASE_URL`、`CASELOOP_API_TOKEN`，新增可选 `CASELOOP_API_PREFIX`（默认 `/v1`）。
- 既有 49 个工具的名称、描述、输入 schema、行为保持不变；A2.0 新增的 4 个动作会由 `/actions/meta` 自动生成 4 个新工具（`cl_case_summary`、`cl_case_export`、`cl_patrol_run_list`、`cl_member_update`），总数 53。测试断言既有工具不变、新工具出现、错误映射不变。
- README 补充 `CASELOOP_API_PREFIX=/api` 兼容旧服务端的说明。

### 6.4 数据可见性

**`case.summary`（新动作，只读）**

- 权限：`tenant_admin/member/viewer`。
- 输入：`{}`。
- 输出：
  ```ts
  interface CaseSummary {
    total: number;
    open: number;              // status != closed
    closed: number;
    reopened: number;
    awaitingAttribution: number; // status == triaged
    recurrenceTotal: number;   // sum(recurrenceCount)
    byStatus: Record<CaseStatus, number>;
    bySeverity: Record<CaseSeverity, number>;
    bySource: Record<CaseSource, number>;
  }
  ```
- 用 group by 查询，不拉全量行；tenant scoped；审计 `entity: "case"`。
- Web 首页 `/` 新增 DashboardPage：
  - 4 个 KPI：未关闭、待归因、已关闭、复发总数。
  - 状态/严重度分布（用现有 `UiBadge` 和简单条形，不引入图表库）。
  - 最近 5 个 case（`case.list`）。
  - 最近 5 条巡检命中（`patrolHit.list`）。
  - 管理员快捷入口：巡检、连接器、LLM、QJ 集成。

**`case.export`（新动作，只读）**

- 权限：`tenant_admin/member/viewer`（viewer 可读导出与列表一致）。
- 输入：
  ```ts
  {
    status?, source?, severity?,
    from?: ISO date, to?: ISO date, // createdAt 范围
    maxRows?: number // 1..5000，默认 5000
  }
  ```
- 输出：`{ filename, contentType: "text/csv; charset=utf-8", content, rowCount }`。
- CSV 列：`id, query, title, description, source, status, severity, assignee_id, recurrence_count, attribution_category, created_at, updated_at`。
- 排序：`createdAt desc, id desc`；超过上限截断并在响应中带 `truncated: true`（或直接 413？选择截断 + `truncated` 标志，UI 提示）。
- UTF-8 BOM；RFC 4180 转义；公式注入防护：以 `= + - @` 开头的单元格前置 `'`。
- `attribution_category` 通过 `currentAttributionId` 左连接；无归因留空。
- 审计 `action: "case.export"`，detail 记录 filters/rowCount。
- 命令层小扩展：`ActionDef.audit` 增加可选 `detail?: (out: O, input: I) => unknown`；`dispatchAction` 写入 `redact(action.audit.detail?.(output, parsed.data) ?? { input: rawInput })`。既有 49 个动作不传 `detail`，行为保持 `{ input: redacted }`；`case.export` 用这个钩子写入 `{ filters, rowCount, truncated }`。新增命令层测试，确保默认行为不变。
- Web CasesPage 增加「导出 CSV」按钮；用 Blob 下载；i18n。

**`patrolRun.list`（新动作，只读）**

- 权限：三种角色。
- 输入：`{ taskId?: string, status?: "running"|"completed"|"failed", cursor?: string }`。
- 输出：`{ rows: PatrolRunDto[], nextCursor?: string }`。
- 排序：`startedAt desc, id desc`；游标格式与 `case.list`/`audit` 一致（`<unix-seconds>:<row-id>`）。
- DTO：`{ id, taskId, taskName, status, stats, startedAt, finishedAt, createdAt }`；`taskName` 通过 `patrol_tasks` 左连接，任务删除后为 null。
- Web PatrolPage 增加「运行历史」区块：任务名、状态、开始/结束、stats 摘要（queries/hits/casesCreated/errors/llmError/truncated）；支持按任务/状态过滤和加载更多。
- 这样 M4 的「run 统计只能查 D1」限制被消除。

### 6.5 A2.0 测试与文档

- 新增/修改 worker 测试：
  - 密码策略（注册 7 位失败、8 位成功）。
  - `member.update` 权限/跨租户/审计。
  - token 列表/吊销跨用户隔离（member 不能看/吊销他人；admin 可以）。
  - `case.summary` 计数、`case.export` CSV 转义/注入/截断、`patrolRun.list` 分页/过滤。
  - `/v1` 与 `/api` 等价（同一动作、同一错误信封）。
- 新增 api-client 测试；MCP 测试保持工具列表不变。
- Web 测试：Dashboard KPI、导出按钮、Patrol run 历史、TokensPage 的 own/all 切换与 owner 列、member 可见性。
- README：`/v1`、api-client、MCP prefix、导出/看板、动作清单（新增 4 个动作，总数 53）。
- A2.0 不新增迁移（仅为读模型/动作/权限/UI）。

## 7. A2.1 运行时对齐（约 1.5–2 周）

### 7.1 Core HTTP 抽取

**端口与上下文**

```ts
// packages/core/src/runtime/services.ts
export interface CoreConfig {
  credentialKey?: string;
  secureCookies?: boolean; // default true
}

export interface CoreServices {
  db: Database;
  sessions: SessionStore;
  passwords: PasswordHasher;
  config: CoreConfig;
  queues: {
    enrich?: JobQueue<EnrichQueueMessage>;
    patrol?: JobQueue<PatrolQueueMessage>;
    attribution?: JobQueue<AttributionQueueMessage>;
    regression?: JobQueue<RegressionQueueMessage>;
  };
  ai?: AiRunner;
  fetchFn?: typeof fetch;
}

export function actionServices(services: CoreServices): ActionServices {
  return {
    credentialKey: services.config.credentialKey,
    enrichQueue: services.queues.enrich,
    patrolQueue: services.queues.patrol,
    attributionQueue: services.queues.attribution,
    regressionQueue: services.queues.regression,
    ai: services.ai,
  };
}
```

```ts
// packages/core/src/runtime/context.ts
export interface AppEnv {
  Bindings: Record<string, unknown>;
  Variables: {
    actor?: Actor;
    tenantId?: string;
    services: CoreServices;
  };
}

export function withServices(
  buildServices: (bindings: Record<string, unknown>) => CoreServices | Promise<CoreServices>,
): MiddlewareHandler<AppEnv>;

export function services(c: Context<AppEnv>): CoreServices;
export function dbFor(c: Context<AppEnv>): Database;
```

**`createApp`**

- `createApp(buildServices)` 安装 `withServices`、错误处理、`createApiApp()`。
- `createApiApp()` 挂载：
  - `GET /health`
  - `/setup`（status）
  - `/auth`（register/login/logout/me）
  - `/actions`（meta + `:name`）
  - `/webhooks`（report）
  - `/audit-logs`
- 同一个 app 挂到 `/v1` 和 `/api`；路径、错误信封、响应形状不变。
- `sanitizeError` 从 worker 迁入 core（DrizzleQueryError 参数脱敏）。
- `zValidator`、`requireAuth`、`requireSession`、`requireRole`、`tenantScope` 迁入 core，改为从 `services(c)` 取 db/sessions/passwords。
- `buildSessionCookie(token, secure)` / `clearSessionCookie(secure)` 在 core；`secure` 来自 `services(c).config.secureCookies ?? true`。
- `dispatchAction` 调用改为：
  ```ts
  const s = services(c);
  await dispatchAction(
    {
      db: s.db,
      services: actionServices(s),
      passwords: s.passwords,
      fetchFn: s.fetchFn,
    },
    actor,
    name,
    body,
  );
  ```

**worker 适配器**

- `packages/worker/src/adapters/cloudflare/db.ts`：现有 `createDb` 移到这里，返回 `Database`（A2 收紧类型，不再需要 `& DrizzleDb` 兼容）。
- `packages/worker/src/adapters/cloudflare/services.ts`：
  ```ts
  export function buildServices(env: Env): CoreServices {
    return {
      db: createDb(env),
      sessions: env.SESSIONS, // 结构满足 SessionStore
      passwords: passwordHasher,
      config: { credentialKey: env.CREDENTIAL_KEY, secureCookies: env.COOKIE_SECURE !== "false" },
      queues: {
        enrich: env.CASE_ENRICH,
        patrol: env.CASE_PATROL,
        attribution: env.CASE_ATTRIBUTION,
        regression: env.CASE_REGRESSION,
      },
      ai: env.AI,
      fetchFn: fetch,
    };
  }
  ```
- `packages/worker/src/index.ts`：`const app = createApp(buildServices);`；`fetch` 判断 `/api/` 或 `/v1/`；`scheduled`/`queue` 保持。
- 删除 A1 shim；worker 测试改为从 `@caseloop/core/*` 导入。测试行为不改，只改 import 路径。
- `Env` 增加 `COOKIE_SECURE?: string`（CF 默认不设 = Secure；自部署/本地 HTTP 可设 false）。

### 7.2 Node server

**包与依赖**

```
packages/server/package.json
  dependencies: @caseloop/core, @hono/node-server, better-sqlite3, drizzle-orm, argon2-wasm-edge
  devDependencies: @types/better-sqlite3, @types/node, esbuild, tsx, typescript, vitest
  scripts: dev (tsx watch src/index.ts), build (esbuild bundle), start, test, typecheck
```

**配置（`src/config.ts`）**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | HTTP 端口；`0` 为临时端口（测试） |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATABASE_PATH` | `./data/caseloop.db` | SQLite 文件；父目录自动创建 |
| `MIGRATIONS_DIR` | `../core/drizzle` | 启动时自动、幂等应用 |
| `STATIC_DIR` | `../web/dist` | SPA 静态资源 |
| `CREDENTIAL_KEY` | 无 | AES-GCM 主密钥；缺失时相关操作 503 fail-closed |
| `COOKIE_SECURE` | `true` | 仅字面 `"false"` 关闭（可信内网 HTTP） |
| `QUEUE_CONCURRENCY` | `2` | 四类队列共享的并发上限 |

**SQLite 适配器**

- `better-sqlite3`；`journal_mode=WAL`、`foreign_keys=ON`、`busy_timeout=5000`。
- `unitOfWork` 映射到 `raw.transaction`；`runSql`/`allSql` 走 Drizzle；返回 `changes`。
- `migrateDatabase` 使用 `drizzle-orm/better-sqlite3/migrator`，迁移目录 `packages/core/drizzle`。
- 启动时建 `sessions` 表（平台适配器表，不进 Drizzle 主 schema）：
  ```sql
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions (expires_at);
  ```
- session store 语义与 KV 版一致：读取时惰性判过期；`put` 带 TTL；`delete` 幂等。

**密码哈希**

- 复用 QJ 的 Node 适配器模式：从磁盘加载 `argon2-wasm-edge` 的 `argon2.wasm` 和 `blake2b.wasm`，`setWASMModules` 一次。
- 参数固定 `iterations=3, memorySize=65536, parallelism=1, hashLength=32, saltLength=16`。
- 跨实现测试：worker 生成的 hash 能在 Node 验证；Node 生成的 hash 能在 worker 验证（固定向量或 smoke）。

**持久化队列（关键设计）**

Cloudflare Queues 提供至少一次投递；Node 进程内队列如果只放内存，崩溃会丢消息。A2 增加一张平台表 `queue_jobs`，由 Node 队列适配器使用；CF 继续用原生 Queues，不写这张表（表在 D1 中为空，成本可忽略）。

```ts
export const queueJobs = sqliteTable("queue_jobs", {
  id: text("id").primaryKey(),
  queue: text("queue").notNull(), // case-enrich | case-patrol | case-attribution | case-regression
  body: text("body").notNull(),   // JSON
  status: text("status", { enum: ["pending", "running", "done", "failed"] })
    .notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  availableAt: integer("available_at", { mode: "timestamp" }).notNull(),
  lastError: text("last_error"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  index("queue_jobs_status_available_idx").on(t.status, t.availableAt),
]);
```

- 新增迁移 `0006_queue_jobs.sql`（A2.1 唯一迁移）。
- Node `JobQueue.send`：插入 `pending` 行，`availableAt = now + delaySeconds`，然后触发 dispatcher。
- `sendBatch`：批量插入。
- Dispatcher：
  - 每 250ms（或事件触发）查询 `status = 'pending' AND availableAt <= now`，按 queue 分派。
  - 原子 claim：`UPDATE queue_jobs SET status='running', attempts=attempts+1, updated_at=now WHERE id=? AND status='pending'`；0 行则跳过。
  - 调用对应 core consumer；成功 `status='done'`；业务错误由 consumer 自己 ack（consumer 返回即成功）；未捕获错误按重试策略：
    - attempts < 3：`status='pending'`, `availableAt = now + backoff(attempts)`（1s/5s）。
    - attempts >= 3：`status='failed'`, `lastError` 截断脱敏。
  - 启动恢复：把所有 `status='running'` 重置为 `pending`（进程崩溃时）。
  - `done`/`failed` 行保留 7 天，由 snapshot retention cron 或独立清理删除（A2.1 可选择只保留 7 天）。
- 这样 Node 与 CF 的 ack/retry 语义一致：consumer 正常返回 = ack；consumer 抛错 = retry。
- 注意：CL 的 consumer 内部已经把业务失败（无连接器、LLM 失败等）写成时间线并正常返回；只有系统级错误抛出，符合重试语义。

**调度器**

- CL 有两个 cron：
  - `23 * * * *`：快照保留 `runSnapshotRetention(db)`。
  - `*/5 * * * *`：巡检 dispatcher `dispatchDuePatrolTasks(db, queues.patrol)`。
- 实现一个小型 cron 解析器，支持：
  - `M * * * *`（每小时第 M 分）
  - `M H * * *`（每天 H:M）
  - `*/N * * * *`（每 N 分钟，N 整除 60 或至少能被 60 整除；`*/5` 必须支持）
  - 其他形式启动时报错，不允许静默不调度。
- `startScheduler({ db, queues, now? })` 返回 `stop()`；每次触发后重新计算下一次；处理器异常只记录日志，不终止循环。
- 启动时不立刻跑 retention；巡检 dispatcher 可以等下一个 5 分钟边界。可选：启动时跑一次 `dispatchDuePatrolTasks`，但要保证幂等（它先推进 nextRunAt 再入队，重复跑安全）。设计选择：启动时跑一次，避免重启后任务延迟。

**HTTP 与静态**

- `createHttpApp({ services, staticDir })`：
  - `createApp(() => services)`。
  - `serveStatic({ root: staticDir })`。
  - SPA fallback：`/api`、`/v1` 前缀不返回 index.html，保持 JSON 404；其他路径返回 `index.html`。
- `startServer(config)`：
  - 打开 SQLite、迁移、建 session 表、装配 services/queues/scheduler。
  - `@hono/node-server` 监听；`close()` 停止 scheduler、关闭队列、关闭 SQLite。
  - 信号 `SIGINT`/`SIGTERM` 优雅退出。

**Docker**

- 根级 `Dockerfile`（多阶段）：
  - build：node:22-bookworm-slim + python3/make/g++ + pnpm；安装依赖；`pnpm --filter web build`；`pnpm --filter @caseloop/server build`；`pnpm --filter @caseloop/server deploy --legacy --prod /out`。
  - runtime：node:22-bookworm-slim；复制 `/out`、server dist、core drizzle、web dist；`ENV DATABASE_PATH=/data/caseloop.db`、`STATIC_DIR=/app/public`、`MIGRATIONS_DIR=/app/drizzle`；`VOLUME /data`；`USER node`；`EXPOSE 3000`。
- `.dockerignore`：node_modules、dist、.wrangler、.git、data。
- 健康检查：`GET /api/health`（或 `/v1/health`）。
- README 把 Docker 作为首要自部署路径；Cloudflare 变成「官方 demo/可选部署」章节。

### 7.3 CLI（MVP）

- 包名 `@caseloop/cli`，bin `cl`，基于 `@caseloop/api-client`。
- 配置：
  - 文件 `~/.config/caseloop/config.json`（`XDG_CONFIG_HOME` 优先）。
  - 环境变量 `CASELOOP_BASE_URL`、`CASELOOP_API_TOKEN`、`CASELOOP_API_PREFIX`、`CASELOOP_TIMEOUT_MS`。
  - flag 优先于 env 优先于文件。
- 命令：
  - `cl config set/show/path`
  - `cl case list/get/create/transition`
  - `cl patrol run <taskId>`
  - `cl regression run/list <caseId>`
  - `cl export cases [--status ...] [-o file.csv]`
  - `--json`、`--base-url`、`--token`、`--api-prefix`、`--timeout`、`-h/-v`。
- 退出码：`0` 成功，`1` 运行时/API 错误，`2` 用法错误。
- token 脱敏；错误信息不回显 token；`config show` 只显示 `cl_…` 前缀。
- 测试：参数解析、config 优先级、token 脱敏、case create/list/transition、export 输出。

### 7.4 A2.1 测试与 CI

- core：
  - `createApp` 路由测试（Node 环境，better-sqlite3）。
  - auth/middleware 测试。
  - `queue_jobs` 类型/迁移测试。
- worker：
  - 现有 40 文件测试改为 core import 后全绿。
  - `/api` 与 `/v1` 等价。
  - `wrangler deploy --dry-run` 通过。
- server：
  - config 解析/默认值/非法值。
  - SQLite 迁移/事务/`changes`。
  - session store TTL/过期/删除。
  - 密码哈希跨实现。
  - 队列：持久化、延迟、重试、失败、崩溃恢复（running → pending）、并发上限。
  - 调度器：`nextRun` 覆盖 `23 * * * *`、`*/5 * * * *`、非法表达式。
  - HTTP：`/api`/`/v1`、静态文件、SPA fallback、未知 API 404。
  - 全链路 smoke：空库启动 → setup/register → login → 创建 case → enrich（stub fetch）→ 巡检 run → 归因 → 回归 → QJ stub → 导出。
  - Docker build/run smoke（CI）。
- api-client/cli/mcp：
  - 构建、类型、单测；既有 49 个 MCP 工具名/schema 不变，新增 4 个工具出现（总数 53）；CLI 对 Node server 的 smoke。
- CI：
  - test 全量；core boundary；client boundary；typecheck core/worker/server；build api-client/cli/mcp/web；wrangler migrations list；Docker build + healthcheck。

## 8. 数据模型变更

| 变更 | 阶段 | 说明 |
| --- | --- | --- |
| `queue_jobs` 表 | A2.1 | Node 持久化队列；D1 中为空；索引 `(status, available_at)` |
| 无其他 schema 变更 | A2.0/A2.1 | A2.0 全部是读模型/动作/权限/UI；member/token/case 不加列 |

- 迁移文件：`packages/core/drizzle/0006_queue_jobs.sql`，由 `pnpm --filter @caseloop/core db:generate` 生成。
- `queue_jobs` 不参与 CF 的 Queues 流程；CF 的 producer/consumer 保持 `wrangler.toml` 现状。
- Node 的 `sessions` 表是 server 适配器表，用幂等 DDL 创建，不进 core 迁移（与 QJ 一致）。
- 不做 D1 → SQLite 数据迁移；Node 从空库开始。

## 9. 兼容性、迁移与清理

### 9.1 兼容性

- `/api` 所有路径、错误信封、action 名称/输入/输出保持不变；`/v1` 是新增别名。
- 49 个既有动作不变；A2.0 新增 `case.summary`、`case.export`、`patrolRun.list`、`member.update`，总数 53。
- MCP 工具名仍为 `cl_<action>`；新增 4 个工具。
- token scopes/trust 语义不变；token 列表/吊销的可见范围收窄是安全修复（见 6.2）。
- Web 继续 `/api`；不强制迁移到 api-client。
- Cloudflare 部署不变；`wrangler.toml` 仅新增可选 `COOKIE_SECURE` 变量（默认不设 = Secure）。
- Node 自部署只支持 `openai_compat` LLM；`workers_ai` provider 在 Node 下按 `llm_not_configured` 降级（与 QJ 一致）。CF 仍支持 `workers_ai`。

### 9.2 A1 shim 清理

删除所有带 `// A1 compatibility shim; remove in A2.` / `// A1 compatibility wrapper; remove in A2.` 的文件：

- `packages/worker/src/actions/*`（除 `routes` 外的 facade/wrapper）
- `packages/worker/src/domain/*`
- `packages/worker/src/connector/*`
- `packages/worker/src/crypto/credentials.ts`
- `packages/worker/src/audit/log.ts`
- `packages/worker/src/auth/{crypto,session,bootstrap}.ts`
- `packages/worker/src/{enrich,patrol,attribution}/consumer.ts`（消费者入口改为 core 直接调用；worker 只保留 `handleQueue` 适配）
- `packages/worker/src/cron/*`
- `packages/worker/src/db/{schema,errors}.ts`

测试文件改为从 `@caseloop/core/*` 导入；不改变断言/行为。worker 只保留 `db/client.ts`（或迁到 `adapters/cloudflare/db.ts`）、`middleware` 删除、`routes` 删除、`validation` 删除。

### 9.3 回滚

- A2.0 独立于 A2.1；A2.0 可单独回滚（动作/UI/CI）。
- A2.1 的 core HTTP 迁移可以按 commit 粒度回滚：先切 worker 到 core app，再删 shim；Node server/Docker 是新增包，不影响 CF。
- `queue_jobs` 迁移是新增表；回滚只需忽略/删除表（Node 数据可重建）。

## 10. 验收标准

### A2.0

- [ ] `pnpm -r test` 全绿；core/worker typecheck 干净；api-client/MCP 构建通过；web build 通过。
- [ ] core boundary 和 client boundary 通过；CI 包含 typecheck/build/migration check。
- [ ] 注册 7 位密码失败、8 位成功；登录存量短密码仍可用。
- [ ] member 只能看到/吊销自己的 token；admin 可以看/吊销全部（all 视图显示 owner）；跨租户 404；Bearer token 仍不能管理 token；TokensPage 对 member 可见、对 viewer 不可见。
- [ ] `member.update` 只允许 admin、只改名字、审计落库。
- [ ] `/v1/actions/*` 与 `/api/actions/*` 行为等价；既有 49 个 MCP 工具名/schema 不变，新增 4 个工具出现（总数 53）；api-client 能调用 meta/action。
- [ ] 首页 Dashboard 展示 KPI/分布/最近 case/最近 hit；viewer 只读。
- [ ] `case.export` CSV 列完整、转义正确、公式注入防护、5000 行上限、审计记录。
- [ ] `patrolRun.list` 分页/过滤正确；PatrolPage 展示 run 历史与 stats。
- [ ] 无新增迁移；Cloudflare 行为不变。

### A2.1

- [ ] `packages/core/src` 无 `@cloudflare/`、`c.env.`、`drizzle-orm/d1`、`db.batch(`、`.run(sql`；core boundary 通过。
- [ ] `packages/worker` 只保留 CF 适配器/入口；A1 shim 全部删除；现有测试改 import 后全绿。
- [ ] `/api` 与 `/v1` 在 worker 和 Node 下行为一致；错误信封一致。
- [ ] Node server 从空目录启动：建库、迁移、setup/register、login、case create、enrich、patrol run、attribution、regression、QJ stub、export、dashboard 全链路通过。
- [ ] 队列持久化：进程在消息 pending/running 时被杀，重启后消息继续消费；延迟消息（QJ 轮询）按时生效；重试 3 次后 `failed`；不重复终态。
- [ ] 调度器支持 `23 * * * *` 与 `*/5 * * * *`；非法 cron 启动报错；stop 后不再触发。
- [ ] Docker 一条命令启动；`/data` 持久化；容器重启数据不丢；`/api/health` 健康。
- [ ] `COOKIE_SECURE=false` 在可信 HTTP 下可登录并保持会话；默认 true。
- [ ] `CREDENTIAL_KEY` 缺失时连接器/LLM 凭据操作保持 503 fail-closed；密钥不出现在日志/响应。
- [ ] CLI 能 config/case create/list/get/transition/export；MCP 能基于 api-client 跑通；token 不泄漏。
- [ ] CF `wrangler deploy --dry-run` 通过；`pnpm -r test` 全绿；CI 包含 Docker smoke。

### 全局

- [ ] 不引入 QJ 的 project 级 IA/角色；不引入 Element Plus；不重写 action RPC。
- [ ] README 把 Docker 自部署写成首要路径，Cloudflare 作为官方 demo/可选部署；API/MCP/CLI 文档更新。
- [ ] 外部指标设计稿保持未实施状态；A2 后另行排期。

## 11. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| Core HTTP 迁移导致行为漂移 | 高 | 路由/中间件按文件迁移，先保留 worker 测试；`/api` 契约测试；`/v1` 与 `/api` 等价测试 |
| Node 进程内队列丢消息 | 高 | `queue_jobs` 持久化 + 启动恢复 + 重试/失败状态；崩溃注入测试 |
| D1 batch 与 SQLite 事务语义差 | 中 | `unitOfWork` 在两种 adapter 分别映射；现有 case/token/member 测试兜底 |
| `*/5` cron 解析错误 | 中 | 明确支持形式 + `nextRun` 单测 + 启动报错；不支持的形式不静默 |
| Argon2 WASM 在 Node 加载失败 | 中 | 复用 QJ 的 Node 适配器；跨实现 hash 测试；启动时 lazy init |
| token 可见范围收窄影响 Web | 低 | 更新 TokensPage own/all 开关；admin 默认 own、可切 all；普通 member 只看到自己 |
| `/v1` 与 MCP 旧配置不兼容 | 低 | MCP 默认 `/v1`，支持 `CASELOOP_API_PREFIX=/api`；README 说明 |
| Node 静态 SPA fallback 吞掉 API 404 | 中 | 排除 `/api`、`/v1`；HTTP 测试覆盖 |
| Docker 构建 better-sqlite3 失败 | 中 | build 阶段安装 python3/make/g++；CI 实跑 Docker build |
| A1 shim 删除导致测试 import 大量变更 | 中 | 先机械替换 import，再删文件；分 commit；测试行为零修改 |
| Node 并发过高打爆外部搜索/LLM | 中 | `QUEUE_CONCURRENCY` 默认 2；共享 limiter；文档说明 |
| PG 未支持被误认为缺陷 | 低 | README/设计明确 A5；Node 只承诺 SQLite |

## 12. 分期与实施顺序

### A2.0（约 1 周）

1. 工程门禁 + CI（0.5–1d）。
2. 账号硬化（密码、member.update、token 收窄 + UI）（1–2d）。
3. api-client + `/v1` + MCP 改造（1–2d）。
4. `case.summary` + Dashboard + `case.export` + `patrolRun.list` + UI（2d）。
5. 测试/README（0.5–1d）。

### A2.1（约 1.5–2 周）

1. **A2.1a Core HTTP**（3–5d）：`CoreServices`/`createApp`/middleware/routes 迁入；worker 切 core app；`/v1`；cookie config；删 shim；测试 import 更新。
2. **A2.1b Node server**（5–6d）：SQLite/session/password/queue/scheduler/static；`queue_jobs` 迁移；bootstrap/close；Docker。
3. **A2.1c CLI**（3–4d）：api-client 命令面；config；测试。
4. **A2.1d 测试/CI/文档**（2d）：全链路 smoke、Docker smoke、README、迁移/部署文档。

A2.1a 必须先于 A2.1b；A2.1c 可与 A2.1b 并行；A2.1d 收尾。

### A5（未来，不在 A2）

- Postgres 方言：`packages/core/dialect/pg` overlay、PG 迁移、序列化事务重试、PG 测试矩阵。
- 预计 2 周+；不阻塞 A2。

## 13. 留给 builder 的决定

以下不改变产品行为，可由实现者决定：

- Node server 默认端口（本设计选 3000；可改 8787，但需同步 README/Docker）。
- 队列重试延迟常量（本设计 `[0, 1s, 5s]`）、dispatcher 轮询间隔（250ms）、`queue_jobs` 保留天数（7 天）。
- `case.export` 的精确列宽/文件名格式（本设计 `caseloop-cases-YYYY-MM-DD.csv`）。
- CLI 子命令的帮助文案与 `--json` 输出细节。
- `member.update` 是否在未来扩展到 status（A2 只做 name）。
- `queue_jobs` 是否在未来改为每队列独立表（A2 用单表 + `queue` 列）。
- Node server 是否提供 `npx` 分发（A2 只做 Docker/源码；不做 npm bin 发布）。

### 13.1 Builder check 裁决（2026-12-08）

- **token owner 与 IA**：`TokenSummary` 增加 `userId/userName/userEmail`；TokensPage 对 `tenant_admin` + `member` 可见，默认 own，admin 可切 all；owner 列只在 all 视图显示。依据：QJ 的 token 页对每个登录用户开放，admin 用 `?all=1` 看全员并带 `userEmail`。
- **`case.export` 审计**：扩展 `ActionDef.audit.detail(out, input)` 可选钩子，默认行为仍是 `{ input: redacted }`；`case.export` 用钩子记录 filters/rowCount/truncated。这是命令层的小扩展，不改变既有动作。
- **MCP 工具数**：既有 49 个工具名/schema 不变；新增 4 个动作自动生成 4 个工具，总数 53。验收与文档按 53 写。

## 14. 一句话总结

**A2 把 CaseLoop 从「Cloudflare 专用 + action RPC + 单客户端」对齐到 QJ 已验证的「core HTTP + Worker/Node 双 runtime + 共享 api-client/CLI/MCP」；A2.0 先补账号/数据/客户端/门禁，A2.1 完成 core HTTP、Node server、持久化队列、Docker 和 CLI，Postgres 留 A5。**
