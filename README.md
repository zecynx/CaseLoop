# SearchBadcase · 搜索 Badcase 闭环平台

面向电商搜索团队的开源 badcase 闭环平台：把散落在 IM 截图、客服工单和运营表格里的 badcase 收进同一个结构化台账，让「上报 → 归因 → 修复 → 验证 → 复发检测」这条链路可追溯、可回归。Agent 是产品的一等公民操作者——补全、巡检、归因、回归与人类使用同一套动作 API，能力对等由结构保证，而不是靠约定。

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)

> **当前进度（M1）**：已完成 monorepo 脚手架、以命令层为中心的领域建模、多租户认证、Bearer API token、成员管理与审计日志。Case 台账、状态机、快照与连接器从 M2 开始落地。当前没有在线 demo，按下方「快速开始」在本地或自己的 Cloudflare 账号运行。

## 产品定位

搜索团队的日常是「发现问题 → 归因 → 修复 → 验证」，但具体 badcase 的跟进往往依赖人工：没有状态机、没有结构化归因、没有回归验证，于是「上周修了这周又坏」反复发生。SearchBadcase 用一个多租户台账统一管理这些 badcase，把双通道入口（被动上报 + 主动巡检）汇入同一个 case 模型，并让 Agent 深度参与补全、巡检、归因和回归验证；人类在 Web UI 上点按钮与 Agent 调用 API/MCP 执行的是同一个领域动作。产品可自部署、可接入任意 REST / Elasticsearch / Solr 搜索源（M2 起），不与某一家公司的搜索架构强耦合。

## 架构：命令层为中心

所有领域操作都定义为**动作（Action）**，集中在 `packages/worker/src/actions/registry.ts` 注册。每个动作声明：

```ts
{
  name: "member.invite",          // 唯一名称，未来直接映射为 MCP 工具名
  description: "...",              // 供 MCP / Agent 阅读
  input: z.object({ ... }),        // zod schema，同时用于校验与工具参数
  permission: { kind: "role", roles: [...] },
  trustDefault: "auto" | "confirm",// M3 信任策略元数据
  audit: { entity: "membership" },
  handler: async (ctx, input) => { ... },
}
```

任何状态变更都必须经过 `dispatchAction`（`packages/worker/src/actions/dispatch.ts`），顺序固定为 **解析 → zod 校验 → 权限 → handler → 审计**。路由层不允许绕过命令层直接写库：

```
Web UI (Vue) ─┐
              ├──▶ POST /api/actions/:name ──▶ dispatchAction ──▶ action handler
未来 MCP ─────┘         （同一动作契约）              │
                                                      ├─ zod 校验
                                                      ├─ 权限（角色 / token）
                                                      └─ 审计（append-only、脱敏）
```

- **Web UI 与未来的 MCP 是同一动作层的两个客户端**。MCP 工具将从 action registry 生成，参数 schema 直接来自 zod，因此人类与 Agent 的行为天然一致。
- **多租户行级隔离**：所有业务表带 `tenant_id`，`Actor` 携带租户与角色；跨租户访问与不存在统一返回 `404`。
- **审计不可绕过**：审计日志 append-only、无外键，实体删除后仍保留；输入中匹配 `/password|token|secret/i` 的字段值写入前替换为 `[redacted]`。
- **认证**：登录会话存 KV（`sb_session` cookie，7 天滑动过期）；Agent 使用 Bearer API token（`cl_…`，只存哈希）。

仓库结构：

| 路径 | 职责 |
| --- | --- |
| `packages/worker` | Hono Worker API、命令层、D1 schema/迁移、KV 会话、审计 |
| `packages/web` | Vue 3 + Vite + Pinia + vue-i18n（中文优先）的 Web UI |
| `packages/mcp` | stdio MCP server 占位；M2 从动作注册表生成真实工具 |
| `docs` | 设计文档与实施计划 |

## 快速开始

前置：Node.js ≥ 20（Vite 7 实际要求 20.19+）、pnpm 10、[wrangler](https://developers.cloudflare.com/workers/wrangler/) CLI 与 Cloudflare 账号。本地开发使用 Miniflare 模拟的 D1 / KV，不需要联网。

```bash
# 1. 安装依赖
pnpm install

# 2. 创建 Cloudflare 资源（一次性）
pnpm --filter worker exec wrangler d1 create searchbadcase-db  # → database_id
pnpm --filter worker exec wrangler kv namespace create SESSIONS # → id
```

把上一步输出的 id 回填到 `packages/worker/wrangler.toml`（`database_name` 保持与远程资源名一致）：

```toml
[[d1_databases]]
binding = "DB"
database_name = "searchbadcase-db"
database_id = "<d1 database_id>"

[[kv_namespaces]]
binding = "SESSIONS"
id = "<kv namespace id>"
```

```bash
# 3. 应用本地迁移（D1 schema）
pnpm --filter worker exec wrangler d1 migrations apply DB --local

# 4. 构建一次前端静态资源（wrangler 的 ASSETS 目录必须存在）
pnpm --filter web build

# 5. 启动 Worker API（本地 D1/KV）→ http://localhost:8787
pnpm --filter worker dev
```

此时打开 <http://localhost:8787> 即可使用构建好的 UI。若要前端热更新，另开一个终端：

```bash
pnpm --filter web dev   # http://localhost:5173，/api 代理到 8787
```

首次打开会跳转到 `/setup`：**首个注册用户自动成为该租户的 `tenant_admin`**，此后公开注册关闭，新成员由管理员在「成员」页邀请。

> **M1 没有任何 secrets**：搜索连接器尚未引入，因此不涉及 `MASTER_KEY` / `CREDENTIAL_KEY`，本仓库也**不提供 `.dev.vars.example`**，本地开发无需创建 `.dev.vars`。M2 引入连接器后再用 `wrangler secret put` 配置。

## 部署

生产部署按「先迁移、再构建、最后发布」的顺序执行，保证代码与 schema 一起上线：

```bash
pnpm --filter worker run deploy
# 等价于：
# bash packages/worker/scripts/deploy.sh
```

`packages/worker/scripts/deploy.sh` 依次执行：

1. `wrangler d1 migrations apply DB --remote` —— 远程 D1 迁移必须先于新代码；
2. `pnpm --filter web build` —— 构建前端，产物由 `ASSETS` binding 一并上传；
3. `wrangler deploy` —— 发布 Worker 与静态资源。

手动执行上述三条命令效果相同。部署前请确认 `packages/worker/wrangler.toml` 中已填入真实的 D1 / KV id，并已 `wrangler login`（CI 中则使用 API token）。

### 资源清单

| 资源 | 绑定 / 名称 | 用途 | 创建方式 |
| --- | --- | --- | --- |
| D1 数据库 | `DB` / `searchbadcase-db` | 业务数据（Drizzle ORM，迁移在 `packages/worker/drizzle`） | `wrangler d1 create searchbadcase-db` |
| KV namespace | `SESSIONS` | 登录会话（7 天滑动过期） | `wrangler kv namespace create SESSIONS` |
| Workers Assets | `ASSETS` | `packages/web/dist` 静态资源 | `wrangler.toml` 已声明，部署时自动上传 |

### CI 自动部署

`.github/workflows/ci.yml` 的 `deploy` job 在以下条件同时满足时运行：

- 推送的是 **tag**（如 `v0.1.0`），普通分支 push / PR 不部署；
- 仓库配置了 secrets `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`。缺失时 job 会打印提示并跳过部署，不会让 CI 变红。

部署 job 复用 `packages/worker/scripts/deploy.sh`，因此同样保证远程迁移在 `wrangler deploy` 之前执行，且只有 `test` / `build-web` 均通过后才会运行。发版示例：

```bash
git tag v0.1.0
git push origin v0.1.0
```

## 开发与验证

```bash
pnpm -r test                                                   # worker + web 全量测试
pnpm --filter web build                                        # 前端产物
pnpm --filter worker exec wrangler deploy --dry-run            # 检查 worker 打包与 bindings
```

## 已知限制 / M2 要求

- **重置密码不会吊销已登录会话**：`member.resetPassword` 只更新密码哈希，现有会话最多仍可存活 7 天（会话 TTL）。M2 将引入按用户的 session versioning，使密码重置立即失效所有已签发会话。

## 与 QueryJudge 的关系

SearchBadcase 是 QueryJudge（搜索相关性测评系统，本仓库同一工作区中的 `../RelevanceEvaluation`）的姊妹项目，两者互补而非替代：

- **QueryJudge** 回答「整体相关性好不好」：组织双盲双评、仲裁、LLM 评分员与 NDCG 指标回归，面向离线测评轮次。
- **SearchBadcase** 回答「这几个具体 badcase 修没修好、为什么坏、会不会复发」：面向具体 case 的状态机、归因证据、快照对比与回归验证。

两者共享同一套技术选型与安全模式（pnpm monorepo、Cloudflare Workers + Hono、D1 + Drizzle、KV 会话、多租户行级隔离、AGPL v3）。M6 将提供可选的 QueryJudge 互通：在 SearchBadcase 中发起针对某个 query 集的测评，把「修这个没把别的搞坏」的验证交给 QueryJudge；未配置 QueryJudge 实例时自动降级为仅做快照对比。

## 许可证

本项目采用 **GNU Affero General Public License v3.0（AGPL v3）** 发布，完整许可证文本见 [LICENSE](LICENSE)。

Copyright (c) 2026 SearchBadcase contributors。

AGPL v3 要求：如果你修改本程序并通过网络向用户提供服务，必须向这些用户提供对应的完整源代码。详见许可证第 13 节。
