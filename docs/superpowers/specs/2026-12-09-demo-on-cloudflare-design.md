# CaseLoop Cloudflare 在线演示设计

- 日期：2026-12-09
- 状态：设计稿，待 builder 审查与用户批准
- 范围：只新增官方 Cloudflare 演示实例（公开落地页、演示账号、种子数据、演示数据源、写守卫、每日重置）；不改变 Node/Docker 自部署与默认 `wrangler deploy` 的产品语义。
- 参考：
  - QueryJudge 演示实现：`../RelevanceEvaluation/packages/core/src/demo/`、`packages/core/src/auth/password-hasher.ts`、`packages/core/src/middleware/demo-guard.ts`、`packages/core/src/routes/demo.ts`、`packages/worker/wrangler.toml` 的 `[env.demo]`
  - QueryJudge 演示计划：`../RelevanceEvaluation/docs/superpowers/plans/2026-11-30-queryjudge-demo-landing.md`
  - CaseLoop 命令层与运行时：`packages/core/src/actions/dispatch.ts`、`packages/core/src/runtime/app.ts`、`packages/worker/src/adapters/cloudflare/services.ts`

## 1. 意图与为什么

CaseLoop 已经完成 M1–M6 与 A2.0/A2.1：54 个动作、完整 Web UI、MCP/CLI、Cloudflare 与 Node 双运行时都已就绪，但 README 明确写着「当前没有在线 demo」，Cloudflare 账号下也没有 caseloop 的 Worker/D1/队列。结果是：功能再完整，外部用户也无法直接看到「上报 → 归因 → 修复 → 回归 → 复发」这条闭环，只能自己用 Docker 起实例再手工造数据。

目标是把官方演示做成 QJ 同级的公开体验：一条链接打开产品介绍页，一键进入管理员或运营视角，看到真实运行中的台账、巡检、归因和回归；访客可以亲手推进 case、确认归因、重跑巡检/回归，数据每天自动重置。演示逻辑必须只存在于 `[env.demo]`，自部署用户零感知。

为什么现在做：
1. 产品已经进入「可展示」阶段，缺的不是功能而是可访问的演示入口。
2. QJ 的 demo 结构已经验证（固定种子、写守卫、每日重置、演示账号、公开落地页），可以按 CaseLoop 的领域适配。
3. 演示数据与演示数据源能把核心 Agent 闭环现场跑通，比静态截图更能说明产品价值。

## 2. 目标 / 非目标 / 反目标

### 目标

1. 新增 `https://caseloop.wangzixin1113.workers.dev` 官方演示实例，由 `wrangler deploy --env demo` 发布。
2. 公开落地页 `/`：产品叙事 + 「管理员视角」「运营视角」一键进入；非 demo 实例按登录/初始化状态显示普通 CTA。
3. 演示账号、固定种子数据、写守卫、每日自动重置四件套齐全。
4. 种子数据覆盖 7 个 case 状态、3 种来源、4 种严重度、巡检 run/hit、归因提案、回归 run、variant 标签与审计日志，页面打开即有内容。
5. 新增仅 demo 生效的内置演示数据源（搜索 + LLM），使「立即巡检」「抓快照」「重跑归因/回归」在无外网、无真实 LLM 的情况下可确定性运行。
6. 演示模式使用 PBKDF2-SHA256（1,000 次）密码哈希，适配 Workers Free 的 10ms CPU 限制；真实/自部署实例继续使用 Argon2id。
7. 默认 `wrangler deploy`、Node/Docker、`/api` 冻结别名、动作契约与现有测试全部不受影响。

### 非目标

- 不做 GitHub Actions 自动部署 demo（v1 用手动脚本；未来可加 tag 触发）。
- 不做 Node 运行时的 demo 模式（`DEMO_MODE` 在 Node 默认 false，不注册演示路由）。
- 不接真实 LLM、真实搜索源或 QueryJudge 在线实例；演示数据源是固定样例。
- 不做多租户演示、租户切换、项目级 IA。
- 不做演示实例的 SLA、限流、监控告警或备份；每日重置即恢复。
- 不做 Landing 的 SEO/多语言；中文优先，沿用现有 zh-CN i18n。

### 反目标（出现即失败）

- `DEMO_MODE`、演示路由、演示守卫出现在默认部署或 Node 自部署中。
- 演示账号可以修改成员、令牌、连接器、LLM Provider、QJ 集成、Trust、Playbook 或巡检任务配置。
- 种子数据不可重复执行；重置后 case/事件/归因/回归计数不一致。
- 演示重置导致已登录访客掉线（固定用户 ID + 不删 KV 会话）。
- 演示密码哈希器被真实用户使用；或 demo 模式仍用 Argon2 导致登录 CPU 超限。
- 公开落地页改变已登录用户的应用入口语义（`/dashboard` 仍必须可直接访问）。
- 种子包含任何真实客户数据、真实凭据或真实外部 endpoint。

## 3. 约束

- **Cloudflare Free CPU**：Worker 单请求 CPU 预算约 10ms。Argon2id（timeCost=3, 64MiB）在 Free 上会超限；演示实例必须用 QJ 同款 PBKDF2-SHA256/1,000 次演示哈希器，只在 `DEMO_MODE=true` 时选择。
- **运行时边界**：`packages/core` 不出现 `@cloudflare/*`/`c.env.`；demo 逻辑放 core，worker/server 只注入配置。
- **D1 限制**：批量写入按每批 ≤50 条语句分块；单条 insert 的值数量需低于 D1 绑定参数上限，种子按行插入而不是一次塞入大量行。
- **命名环境**：wrangler 命名环境不继承 binding，`[env.demo]` 必须重新声明 D1/KV/Assets/Queues/AI/Triggers；`name = "caseloop"` 保证 workers.dev 地址不带 `-demo` 后缀。
- **固定时区**：重置 cron 使用 UTC（`47 3 * * *`），README/落地页明确标注 UTC。
- **数据真实性**：所有演示租户、用户、商品、case、快照都是虚构数据；商品品牌使用虚构名。
- **资源命名**：D1 `caseloop-db`、KV `caseloop-SESSIONS`、队列沿用 `case-enrich` / `case-patrol` / `case-attribution` / `case-regression`，与 QJ 的 `queryjudge` 资源并存。
- **账号**：Cloudflare 账号已登录（`wangzixin1113@gmail.com`），workers.dev 子域为 `wangzixin1113`；demo worker 名 `caseloop`。

## 4. 方案取舍

### 方案 A：纯种子演示

种子出所有 case/快照/巡检命中/归因/回归 run；不做演示搜索源与 LLM。访客可以浏览、推进状态、确认/拒绝归因，但「立即巡检」「抓快照」「重跑归因」会因假 endpoint/缺少 LLM 失败。

优点：工作量最小，风险最低。代价：产品最核心的 Agent 闭环有「死按钮」，演示时无法现场证明巡检、归因、回归真的能跑。

### 方案 B：种子 + 内置演示数据源 + 演示 LLM（选定）

在 A 的基础上，demo 模式额外挂两个公开端点：

- `GET /api/demo/search`：按 query 返回固定商品结果（含零结果/结果数下降/类目集中样例）；
- `POST /api/demo/llm/v1/chat/completions`：OpenAI 兼容响应，按 system prompt 返回确定性的巡检评分、异常描述、归因提案、回归判定 JSON。

种子的连接器、LLM Provider、巡检任务全部指向这两个端点。访客点「立即巡检」「抓快照」「重跑归因/回归」都会真的产生新快照、hit、case 和 run，不依赖外网、不产生 LLM 费用、结果可复现。

优点：真正走通闭环，最接近 QJ「走真实系统」的体验；演示数据源完全离线、可控。代价：多两个 demo 端点和一套固定样例，约 1 个任务包的工作量。

### 方案 C：种子 + 只做规则巡检

只加 demo 搜索源，规则巡检/快照可跑；归因和 LLM 回归仍只展示种子结果。工作量居中，但「Agent 归因」卖点仍不能现场演示，故不选。

**结论：方案 B。** 演示的核心不是页面，而是闭环能跑；两个固定端点把「能跑」的成本压到最低，且严格隔离在 demo 模式内。

## 5. 演示模式总开关与账号

### 5.1 配置

`CoreConfig` 新增三个可选字段：

```ts
export interface CoreConfig {
  credentialKey?: string;
  secureCookies?: boolean;
  demoMode?: boolean;        // 只有 DEMO_MODE === "true" 时为 true
  demoResetToken?: string;   // POST /api/demo/reset 的 Bearer secret
  demoBaseUrl?: string;      // 演示连接器/LLM Provider 指回的公开 origin
}
```

Worker `Env` 新增 `DEMO_MODE?`、`DEMO_RESET_TOKEN?`、`DEMO_BASE_URL?`；`buildServices` 注入 `config.demoMode` 等字段。Node server 不读取这些变量，示例配置保持 demo 关闭。

`packages/core/src/demo/gate.ts`：

```ts
export const DEMO_RESET_CRON = "47 3 * * *";
export function isDemoMode(config: CoreConfig): boolean {
  return config.demoMode === true;
}
```

演示路由只在 demo 模式返回内容；非 demo 一律 404。

### 5.2 账号与身份

| 账号 | 邮箱 | 密码 | 角色 | 用途 |
| --- | --- | --- | --- | --- |
| 演示管理员 | `demo-admin@caseloop.dev` | `demo2026` | `tenant_admin` | 看全部页面；配置写操作被守卫拦截 |
| 演示运营 | `demo-member@caseloop.dev` | `demo2026` | `member` | 上报/分诊/归因/巡检/回归的真实工作流 |
| 林晓 | `lin.xiao@caseloop.dev` | 不可登录 | `member` | 成员列表填充 |
| 周宁 | `zhou.ning@caseloop.dev` | 不可登录 | `viewer` | 成员列表填充 |
| 陈默 | `chen.mo@caseloop.dev` | 不可登录 | `viewer` | 成员列表填充 |

- 固定 ID：`demo-user-admin`、`demo-user-member`、`demo-user-lin`、`demo-user-zhou`、`demo-user-chen`、`demo-tenant`。
- 演示账号密码在 seed 时用 `services.passwords.hash` 生成；假用户写死 `demo-no-login`（任何 verify 都失败）。
- **重置保留身份行**：租户/用户/成员不删除，seed 用 update/upsert 更新名称、密码 hash 与角色；只有业务表被清空重灌。这样重置期间和重置后都不会出现已登录访客 401，会话 KV 也不需要清理。
- `setup_state` 写入 `bootstrap` sentinel，关闭公开注册；重置时不删除该行。
- 登录方式与普通账号完全一致：`POST /api/auth/login`，不新增 demo 专用登录端点。落地页「一键进入」只是前端调用普通登录接口。

### 5.3 演示密码哈希器

从 QJ 移植 `createDemoPasswordHasher` / `selectPasswordHasher`：

- PBKDF2-SHA256，1,000 次，16 字节 salt，256-bit key，编码 `pbkdf2-sha256$1000$<hex salt>$<hex hash>`。
- 只接受 1–10,000 次迭代的合法 hash；格式损坏、长度不符、迭代超界一律 fail closed。
- 对 `$argon2` 旧 hash 提供 `legacyVerify` 回退（调用强哈希器），避免种子/测试历史数据无法登录。
- Worker `buildServices`：

```ts
const config = { ..., demoMode: env.DEMO_MODE === "true", ... };
passwords: selectPasswordHasher(config.demoMode, argon2PasswordHasher)
```

- 只有 demo 实例使用弱哈希；默认/Node 继续 Argon2id。README 明确写出这一点。

## 6. 演示数据（seed）

### 6.1 结构

新增 `packages/core/src/demo/`：

| 文件 | 职责 |
| --- | --- |
| `constants.ts` | 固定 ID、账号、密码、租户名、`DEMO_GUARDED_ACTIONS` |
| `fixtures.ts` | 商品目录、query 语料、case 故事、时间线文案 |
| `seed-base.ts` | 清空演示租户 + 租户/用户/成员/playbook/连接器/LLM Provider/巡检 query |
| `seed-cases.ts` | 12 个 case + 事件 + 归因 + 快照 + 回归 run |
| `seed-patrol.ts` | 巡检任务、历史 run、hit |
| `seed.ts` | 编排 `seedDemoData(db, deps)`；`wipeDemoTenant` |
| `password-hasher.ts`（或 `auth/` 下） | PBKDF2 演示哈希器与选择器（与 QJ 对齐） |

`seedDemoData` 签名：

```ts
export interface DemoSeedDeps {
  passwords: PasswordHasher;
  credentialKey: string; // 加密连接器 authConfig（type:none 也需要）
  baseUrl: string;       // 如 https://caseloop.wangzixin1113.workers.dev
}
export async function seedDemoData(db: Database, deps: DemoSeedDeps): Promise<void>;
```

- **幂等**：先 `wipeDemoTenant` 再插入；连续执行两次，各表行数一致。
- **分批**：每个 `db.unitOfWork` 最多 50 条语句；行数多的表按行插入，避免 D1 参数上限。
- **时间**：所有 `createdAt/startedAt/finishedAt` 相对 `Date.now()` 生成（最近 14 天），保证演示看起来是「最近发生」；事件时间严格递增。
- **一致性**：`cases.currentAttributionId` 指向已确认 attribution；`case_events` 的 transition 链与当前状态一致；`patrol_hits.snapshotId` 指向真实快照；`regression_runs.caseId` 真实存在；`patrol_hits.caseId` 与 case 来源一致。

### 6.2 清空顺序

按外键安全顺序删除演示租户的业务行，**不删除租户/用户/成员**：

```
audit_logs → regression_runs → patrol_hits → patrol_runs → patrol_tasks →
patrol_queries → attribution_runs → attributions → case_events → snapshots →
cases → playbooks → llm_providers → search_connectors → qj_integrations →
trust_policies → api_tokens
```

- 不删除 `setup_state`，也不删除 `tenants` / `users` / `memberships`：seed 用 update/upsert 保证名称、密码 hash、角色正确。这样重置窗口内 `/api/auth/me` 与任何已认证动作都不会 401。
- 所有业务表删除按 `tenant_id` 限定；`case_events`/`attributions`/`snapshots` 通过 case 子查询或先查出 case id 限定。
- **在途队列消息**：重置前已入队的 enrich/patrol/attribution/regression/QJ 轮询消息可能指向旧业务行。消费者会复查 case/run 是否存在以及状态是否匹配，缺失即 ack；patrol 消息使用固定 task id，最坏情况是多跑一次巡检、多出一条历史 run/hit，在下一次每日重置时清除。演示接受这一点，不为重置引入 generation/暂停队列机制。

### 6.3 基础数据

- 租户：`星云商城 · 搜索体验组`（`demo-tenant`）。
- 成员：5 人（见 5.2）。
- Playbook：`标准归因 Playbook`，使用 `DEFAULT_PLAYBOOK_STEPS`，`isDefault = true`。
- 连接器：`演示商品搜索（内置）`，`generic`，endpoint `${baseUrl}/api/demo/search`，`authConfig = { type: "none", name: "", value: "" }` 经 `CREDENTIAL_KEY` 加密；requestTpl/responseMap 使用 `CONNECTOR_PRESETS` 的 generic 预设。
- LLM Provider：4 行，purpose 分别为 `patrol` / `attribution` / `description` / `regression`，`openai_compat`，baseUrl `${baseUrl}/api/demo/llm/v1`，model `caseloop-demo`，apiKey null，enabled true。
- 巡检 query：8–10 条，分 `核心词` / `长尾词` / `品牌词` 三层；包含 `零结果测试词` 和 `儿童保温杯`（结果数下降/低相关样例）。

### 6.4 Case 故事（12 个）

| # | query | source | status | severity | 演示重点 |
| --- | --- | --- | --- | --- | --- |
| 1 | 无线蓝牙耳机 | patrol | reopened | critical | 已关闭后被同规则再次命中，`recurrenceCount = 1`；详情页展示复发时间线 |
| 2 | 女士羊毛大衣 | manual | attributed | high | Agent 提案「召回」已由人类确认；另有一条被拒绝的「排序」提案 |
| 3 | 儿童保温杯 | webhook | triaged | medium | 待人类确认的 Agent 归因提案（召回，86%）；巡检低相关命中 |
| 4 | iPhone 15 手机壳 | manual | new | low | 刚上报，尚未分诊 |
| 5 | 猫粮 10kg | patrol | pending_regression | high | 回归 passed，QJ 指标 done，等待人类关闭 |
| 6 | 空调 1.5匹 | manual | closed | medium | 完整生命周期，人工确认「数据」归因 |
| 7 | 露营帐篷 | patrol | fixing | medium | 回归 failed，系统自动退回修复中 |
| 8 | 防晒霜 50ml | manual | attributed | low | 人类确认「排序」归因 |
| 9 | 机械键盘 87键 | webhook | triaged | high | 待确认的 Agent「排序」提案（78%） |
| 10 | 婴儿纸尿裤 | patrol | new | low | 最近巡检 hit 自动开的 case，尚未处理 |
| 11 | 运动鞋 42码 | manual | fixing | critical | variant `exp-0912:B`；有一次 error 回归 run |
| 12 | 咖啡豆 1kg | manual | closed | medium | variant `exp-0912:control`；完整生命周期 |

每个 case 都写 3–6 条 `case_events`：上报/创建、进入 triaged、归因提案/确认/拒绝、快照、回归、note。`actorType` 按来源使用 `user` / `token` / `system`。

### 6.5 归因与回归

- 归因：6 条左右。已确认 4 条（#1 召回、#2 召回、#5 排序、#6 数据、#7 召回、#8 排序中选 4–5 条）；`proposed` 2 条（#3、#9）；被拒绝 1 条（#2 的排序）。
- `attribution_runs`：3 条 completed（带 steps JSON），1 条 failed（LLM 错误）用于展示失败态。
- 快照：每个已归因/修复/回归的 case 至少 1 张；需要 diff 的写 2 张，`diffSummary` 形状为 `{ added, removed, rankChanged, total }`。
- 回归 run：5 条覆盖 `passed` / `failed` / `error` / `running`，方法覆盖 `rule_replay` / `llm_diff`；#5 带 `qjStatus = done` 与 `qjMetrics.overall.{ndcg,precision,mrr}`；#7 的 failed run 触发过自动退回事件；#11 的 error run 带 reason。
- 巡检历史：4 条 completed + 1 条 failed run；5 条 hit，其中 4 条 `caseId` 已回填、1 条 `caseId = null`（展示「未开 case」）；至少 1 条 hit 带 `snapshotId` + 冻结 `ruleConfig`，供回归 rule_replay 使用。
- 巡检任务：2 条。
  - `核心词每日巡检`：enabled，`intervalMinutes = 1440`，`nextRunAt = now + 24h`，`llmJudge = true`，`llmThreshold = 2`，规则 `{ zeroResults: true, resultCountDropPct: 40 }`。重置后不会自动跑：初始数据始终是 12 个 case / 5 条 hit；访客手动点「立即运行」才产生新快照、hit 和可能的第 13 个 case。每日重置把 `nextRunAt` 重新推到未来，dispatcher 不会自动触发。
  - `长尾词巡检`：`enabled = false`，`nextRunAt = null`，展示暂停态。
- 审计日志：8–10 条（case.create、case.transition、case.confirmAttribution、patrolTask.run、snapshot.capture、regression.run、member.invite、llmProvider.create），detail 已脱敏，供 `/admin/audit` 展示。

## 7. 内置演示数据源

两个端点都挂在 core app 的 `/api/demo/*` 下，只在 `isDemoMode` 时生效；非 demo 返回 404。无需登录，响应 `Cache-Control: no-store`。

### 7.1 `GET /api/demo/search`

- Query 参数：`q`（必填，1–200 字符）、`size`（可选，默认 10，上限 20）。
- 响应：

```json
{
  "data": [
    {
      "id": "demo-p-001",
      "title": "星云降噪蓝牙耳机 Pro",
      "category": "耳机",
      "image_url": null,
      "price": "399.00"
    }
  ]
}
```

- 固定语料：`fixtures.ts` 维护 query → 商品数组的映射；未命中的 query 返回 6 条通用商品。
- 特殊样例：
  - `零结果测试词` → `data: []`，触发 `zero_results`。
  - `儿童保温杯` → 4 条且类目集中，配合种子里的 8 条历史快照触发 `resultCountDropPct`；LLM 评分给低分。
- 响应字段与 generic connector 的 responseMap 对齐（items `$.data[*]`，id/title/category/image_url/price）。

### 7.2 `POST /api/demo/llm/v1/chat/completions`

- 接收 OpenAI Chat Completions 请求体；必须包含 `messages` 数组。
- 按 system prompt 识别用途，返回 OpenAI 兼容响应：

```json
{
  "id": "chatcmpl-demo",
  "object": "chat.completion",
  "model": "caseloop-demo",
  "choices": [
    {
      "index": 0,
      "message": { "role": "assistant", "content": "{\"category\":\"召回\",...}" },
      "finish_reason": "stop"
    }
  ],
  "usage": { "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 }
}
```

- 判定规则：
  - 巡检相关性（system 含「巡检助手」「相关性」）：从用户消息的 ```json 围栏解析条目数，返回 `{"scores":[...]}`；`儿童保温杯` 返回 `[0,1,1,0]`，其他返回全 3。
  - 巡检描述（system 含「异常描述」）：返回 `{"description":"演示：..."}`。
  - 归因（system 含「badcase 归因助手」）：按 query 关键词映射类目（耳机→召回、大衣→同义词、猫粮→排序、空调→数据、默认→其他），返回 `{"category","confidence","hypothesis","evidenceRefs"}`。
  - 回归（system 含「回归验证助手」）：默认 `{"passed":true,"confidence":80,"reasoning":"..."}`；query 含「仍异常」时返回 false。
  - 其他（如 `llmProvider.test` 的 ping）：返回 `{"ok":true}`。
- 所有输出都是固定字符串拼出的合法 JSON，不调用外部服务、不读取数据库。
- 端点只用于演示；真实 LLM 仍走用户配置的 provider。

## 8. 写守卫

### 8.1 服务端

在 `packages/core/src/routes/actions.ts` 的 `POST /:name` 内，`actor` 解析完成、`dispatchAction` 之前检查：

```ts
if (
  isDemoMode(services(c).config) &&
  DEMO_ACCOUNT_IDS.has(actor.userId ?? "") &&
  DEMO_GUARDED_ACTIONS.has(name)
) {
  return c.json({ error: "demo_guarded" }, 403);
}
```

- 两个演示账号（admin/member）都受守卫；真实账号即使存在也不拦截。
- 因为所有写操作都走动作 RPC，这一处即可覆盖 Web/MCP/CLI 所有客户端。
- `DEMO_GUARDED_ACTIONS` 至少包含：

| 领域 | 被拦截动作 |
| --- | --- |
| 成员 | `member.invite`、`member.update`、`member.resetPassword`、`member.disable` |
| 令牌 | `token.create`、`token.revoke` |
| 连接器 | `connector.create`、`connector.update`、`connector.delete` |
| LLM | `llmProvider.create`、`llmProvider.update`、`llmProvider.delete` |
| QJ | `qjsIntegration.set`、`qjsIntegration.delete` |
| Trust | `trust.set` |
| Playbook | `playbook.update` |
| 巡检配置 | `patrolQuery.create`、`patrolQuery.delete`、`patrolTask.create`、`patrolTask.update`、`patrolTask.delete` |

- 允许：`case.create`、`case.transition`、`case.submitAttribution`、`case.confirmAttribution`、`case.rejectAttribution`、`attribution.run`、`regression.run`、`patrolTask.run`、`patrol.openCase`、`snapshot.capture`、`connector.test`、`llmProvider.test`、`case.export` 及所有只读动作。
- 403 错误码固定 `demo_guarded`；前端识别后显示「演示环境已禁用此配置操作」类提示。

### 8.2 UI

- `useDemoStatus` composable 请求 `GET /api/demo/status`（公开），缓存结果；失败时按非 demo 处理。
- `AppLayout` 顶部显示 demo banner：`演示环境 · 数据每日 03:47（UTC）重置 · 配置类写操作已禁用`，并提供「返回介绍页」链接。
- 配置类页面隐藏/禁用明显的破坏性按钮（连接器、LLM Provider、QJ 集成、成员、令牌、Trust、巡检任务的新建/编辑/删除）；服务端守卫是最终保障。
- 演示账号不隐藏工作流按钮：上报、状态推进、归因确认/拒绝、巡检立即运行、抓快照、回归重跑保持可用。

## 9. 公开落地页与导航

### 9.1 路由

- `/` 改为公开 `LandingPage`，无需登录；`PUBLIC_PATHS` 增加 `/`。
- Dashboard 从 `/` 迁到 `/dashboard`，路由 name 保持 `dashboard`；AppLayout 首页导航、品牌链接、登录默认 redirect、Setup 完成跳转、403 返回首页都改到 `/dashboard`。
- `/login`、`/setup`、`/403` 保持现状。
- 根路由不再套 `AppLayout`。

### 9.2 CTA 解析

```ts
type LandingCta =
  | { kind: "demo" }     // demo 实例：两个身份入口
  | { kind: "console" }  // 已登录：进入控制台
  | { kind: "setup" }    // 未初始化：创建管理员
  | { kind: "login" };   // 其他：登录
```

优先级：demo → console → setup → login。demo 实例始终显示两个身份入口，点击后调用普通登录接口并 `router.push("/dashboard")`；切换身份即重新登录。

### 9.3 页面内容

中文优先，沿用现有 tokens/theme/字体；不引入新组件库。结构：

1. 顶部导航：CaseLoop 字标、锚点（闭环 / 能力 / Agent）、GitHub、CTA。
2. Hero：一句话定位（「让每一个搜索 badcase，都有始有终」）、副文案、两个身份按钮（demo）或登录/初始化按钮、小尺寸产品示意（统计卡 + case 时间线），CSS 绘制，不用图片。
3. 闭环段：上报 → 补全 → 分诊 → 归因 → 修复 → 回归 → 复发，7 步横向/纵向流程。
4. 能力网格：双通道入口、7 状态机、巡检引擎、Agent 动作对等、QueryJudge 互通、Docker 自部署。
5. Agent 段：动作注册表/MCP/API 对等的简短代码或表格示意。
6. 底部 CTA + 页脚（AGPL v3、GitHub、演示说明）。

新增 i18n key `page.landing.*` 到 `packages/web/src/locales/zh-CN.ts`；新增 `packages/web/src/demo.ts` 存放公开演示账号常量与登录函数。

## 10. 部署与运维

### 10.1 Cloudflare 资源

**Worker 归属**：`[env.demo] name = "caseloop"`，演示就是这个账号的官方 Cloudflare 部署，地址 `https://caseloop.wangzixin1113.workers.dev`。顶层 `name = "caseloop"` 仅保留为自部署模板，D1/KV id 是占位值；本账号只运行 `deploy:demo`，不执行顶层 `wrangler deploy`（占位 id 也会让它先失败）。`deploy.sh` 保持不变。

首次创建（一次性）：

```bash
pnpm --filter worker exec wrangler d1 create caseloop-db
pnpm --filter worker exec wrangler kv namespace create caseloop-SESSIONS
pnpm --filter worker exec wrangler queues create case-enrich
pnpm --filter worker exec wrangler queues create case-patrol
pnpm --filter worker exec wrangler queues create case-attribution
pnpm --filter worker exec wrangler queues create case-regression
```

- 把 D1 `database_id` 与 KV `id` 回填到 `[env.demo]` 对应 binding。
- `[env.demo]` 设置 `name = "caseloop"`、`DEMO_MODE = "true"`、`DEMO_BASE_URL = "https://caseloop.wangzixin1113.workers.dev"`。
- 重新声明 `assets`、四个 queues producers/consumers、`ai`、`triggers`（`23 * * * *`、`*/5 * * * *`、`47 3 * * *`）。
- Secrets：

```bash
pnpm --filter worker exec wrangler secret put CREDENTIAL_KEY --env demo
pnpm --filter worker exec wrangler secret put DEMO_RESET_TOKEN --env demo
```

- `CREDENTIAL_KEY` 用新生成的 32 字节 key，与本地/其他实例不复用；`DEMO_RESET_TOKEN` 用 `openssl rand -hex 32`。

### 10.2 发布脚本

新增 `packages/worker/scripts/deploy-demo.sh`（根脚本 `pnpm --filter worker run deploy:demo`）：

1. `wrangler d1 migrations apply DB --remote --env demo`；
2. `pnpm --filter web build`；
3. `wrangler deploy --env demo`；
4. 若环境变量 `DEMO_RESET_TOKEN` 已设置，`curl -X POST https://caseloop.wangzixin1113.workers.dev/api/demo/reset -H "Authorization: Bearer $DEMO_RESET_TOKEN"`；否则打印手动重置命令。

默认 `deploy.sh` 不变；Node/Docker 完全不受影响。v1 不接 CI；README 写明手动部署步骤与重置命令。

### 10.3 重置

- `POST /api/demo/reset`：非 demo 404；demo 但未配置 `DEMO_RESET_TOKEN` 503 `demo_reset_not_configured`；token 不匹配 401；成功 `{ ok: true }`。
- 每日 cron `47 3 * * *`：Worker `handleScheduled` 识别后调用 `seedDemoData`，失败只记录日志，不影响服务；下一次 cron/手动重置恢复。
- 重置不删除 KV 会话；固定用户 ID 让已登录访客继续可用。
- 重置时若 `CREDENTIAL_KEY` 缺失/畸形，seed 失败（连接器无法加密）；README 把 secret 设置列为发布前置条件。

## 11. 安全与隐私

- 演示数据全部虚构；不包含真实 query、商品、客户、凭据。
- 演示搜索/LLM 端点不访问外网、不读数据库；只返回固定样例。
- 重置端点用 Bearer secret；cron 不暴露公网入口。
- 配置写守卫覆盖全部动作客户端；成员/令牌/连接器/LLM/QJ/Trust/Playbook/巡检配置不可被访客修改。
- 演示账号不能创建 API token，避免脚本绕过 UI 持续写库。
- PBKDF2 演示哈希器仅用于公开共享 demo 账号；README 明确禁止用于真实租户。
- 不做限流；演示实例公开可写，依赖每日重置恢复。若后续被滥用，可在 Cloudflare 侧加 Rate Limiting 规则（非 v1）。

## 12. 测试与验收

### 12.1 自动化

- Core（better-sqlite3）：
  - demo 哈希器：PBKDF2 roundtrip、错误密码、畸形/超界 hash fail closed、argon2 legacy fallback。
  - seed：首次 seed 与连续两次 seed 行数一致；demo 账号角色正确；`setup_state` 存在；12 个 case 覆盖 7 状态；`currentAttributionId` 指向 confirmed；patrol hit 的快照/回归 run 引用有效；重置保留身份行，重置后 `/api/auth/me` 仍 200；指向已删除 case 的队列消息被 ack 而不是写脏数据。
  - 守卫：demo admin 调 `connector.create` 返回 `demo_guarded`；调 `case.create` 成功；非 demo 模式不拦截。
  - demo 路由：非 demo 404；demo status 返回 cron；reset token 缺失/错误/正确三态；search 的零结果/正常/大小写；LLM 四类 prompt 返回合法 JSON。
- Worker（D1 + vitest pool）：
  - `DEMO_MODE=true` 时 status true、reset 成功、登录 demo 账号成功（PBKDF2 在 workerd 下可运行）。
  - 默认 env 下 `/api/demo/*` 404、seed 不触发、守卫不拦截。
  - scheduled `DEMO_RESET_CRON` 只在 demo 模式执行。
  - `wrangler deploy --dry-run --env demo` 通过。
- Web：
  - Landing CTA 四种状态解析；未登录访问 `/` 不跳登录；`/dashboard` 仍需登录。
  - demo 身份按钮调用登录并跳 `/dashboard`；非 demo 显示登录/初始化。
  - `useDemoStatus` 失败降级为非 demo。
- 现有全量测试保持绿色。

### 12.2 手工 smoke（部署后）

1. `curl https://caseloop.wangzixin1113.workers.dev/api/health` → `{"ok":true}`。
2. `curl /api/demo/status` → `{demo:true, resetCron:"47 3 * * *"}`。
3. 打开 `/`：看到落地页；点「管理员视角」进入 dashboard；退出后点「运营视角」进入。
4. Dashboard 有统计；台账 12 条；打开 #3「儿童保温杯」看到 pending 归因，确认后状态变 attributed。
5. 打开巡检页，点「立即运行」，等待 run completed，看到新 hit/snapshot；触发 zero_results 或低相关。此时台账可能短暂变成 13+ 条，属预期，重置后恢复 12 条。
6. 打开 #5 猫粮详情：回归卡片 passed + QJ 指标；尝试关闭（允许）。
7. 打开 #7 露营帐篷：回归 failed，状态 fixing，时间线有系统退回事件。
8. 新建一个 case → 抓快照（demo 搜索源）→ 转 triaged → 归因 Agent 产出提案（demo LLM）→ 确认。
9. 管理员视角打开连接器/LLM/成员/令牌页：按钮隐藏或点击返回 `demo_guarded`。
10. 手动 `POST /api/demo/reset`：数据恢复初始 12 条，已登录会话仍有效。

## 13. 留给 builder 的决定

- 演示商品目录、case 文案、归因假设的具体措辞；以真实感和中文可读性为准。
- Case 事件的具体时间线与 payload 细节；只要与状态机、attribution/regression 引用一致。
- 落地页的具体版式、留白、动效；使用现有 tokens，保持与 QJ 同级但属于 CaseLoop 的视觉语言。
- UI 隐藏按钮的具体位置；服务端守卫是权威，UI 只是体验优化。
- 种子行数可在 12 个 case 的框架内微调；验收要求覆盖 7 状态、3 来源、4 严重度、variant、QJ 指标、巡检 hit 与回归失败态。
- Cloudflare 资源创建的具体命令顺序；以 wrangler 实际输出为准。

## 14. 验收标准

- 公开 demo 地址可用，落地页与两个身份入口工作。
- 演示数据完整、页面无空白核心区块；重置幂等。
- 访客可以真实完成至少一条「新建 case → 抓快照 → 分诊 → Agent 归因 → 确认」和一条「巡检立即运行 → hit → 开 case」。
- 配置写操作在服务端被 `demo_guarded` 拦截。
- 演示密码登录在 Workers（Free 预算）下不超时。
- 默认 `wrangler deploy`、Node 自部署、现有测试与 `/api` 兼容性不受影响。

## 15. Builder check 后的决定（builder 可据此排计划）

1. **重置期间不制造 401**：身份行（租户/用户/成员）保留并 upsert，只清业务表。在途队列消息不做 generation/暂停机制；消费者按 case/run 是否存在与状态是否匹配自行 ack，最坏情况多一条历史 run/hit，下次重置清除。
2. **不自动跑巡检**：`核心词每日巡检` 的 `nextRunAt = now + 24h`，初始状态固定为 12 个 case / 5 条 hit。只有访客手动点「立即运行」才产生新数据；每日重置把 `nextRunAt` 推回未来。
3. **demo 拥有 `caseloop` Worker 名**：本账号的官方 Cloudflare 部署就是 demo，只运行 `deploy:demo`；顶层配置保留为自部署模板（占位 D1/KV id），不在本账号执行顶层 `wrangler deploy`，`deploy.sh` 不改。
