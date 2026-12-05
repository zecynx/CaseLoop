# SearchBadcase · 搜索 Badcase 闭环平台 — 设计文档

日期：2026-12-05
状态：待批准

## 意图与 Why

电商搜索团队的核心工作链路是"发现问题 → 归因 → 修复 → 验证"。姊妹项目 QueryJudge（../RelevanceEvaluation）已经覆盖了"评估/发现问题"中的整体测评环节（双人盲评、仲裁、LLM 裁判、NDCG 指标回归），回答"整体好不好"。SearchBadcase 回答另一半问题："这几个具体的 badcase 修没修好、为什么坏、会不会复发。"

今天搜索团队的 badcase 散落在 IM 群截图、客服工单、运营表格里，靠人肉跟进：没有状态机、没有结构化归因、没有回归验证，"上周修了这周又坏"是常态。这是一个高频、真实、几乎没有好工具的痛点。

产品的差异化定位：**Agent 是产品的一等公民操作者**，贯穿上报补全、巡检发现、自动归因、回归验证全链路；人类和 Agent 通过同一套动作 API 操作同一个台账，能力对等由结构保证。

## 目标

1. 统一的 badcase 台账：双通道入口（被动上报 + 主动巡检）汇入同一个 case 模型，走同一个状态机。
2. Agent 深度参与闭环：
   - 补全 Agent：低质量被动上报（一句话描述）→ 自动重放 query、抓结果快照、补全上下文。
   - 巡检 Agent：定时对分层 query 池巡检，规则 + LLM 判定异常自动开 case；对比历史快照发现"悄悄变坏"。
   - 归因 Agent：自动跑诊断 playbook，输出归因假设（类目 + 置信度 + 证据），人类只做确认。
   - 回归 Agent：case 标记修复后自动重放验证；可选触发 QueryJudge 相关性回归，验证"修这个没把别的搞坏"。
3. 复发检测：巡检再次命中已关闭 case 的同类问题 → 自动 reopen 并标记复发。
4. 通用产品：任何搜索团队自部署即可接入自己的搜索接口（REST/Elasticsearch/Solr），LLM 用 OpenAI 兼容 provider 配置。
5. API/MCP 优先的领域建模（方案 C，见下）：所有领域动作定义为命令式 API，Web UI 与 MCP 是同一动作层的两个客户端。

## 非目标

- 不做流量分发 / A/B 实验平台（需要嵌入线上分流链路，且各厂内部基建成熟）。
- 不做搜索配置台：不直接改写词库、分词规则、排序配置。修复动作以"建议 + 外链"形式呈现，深度对接留给用户自己的系统。
- 不替代 QueryJudge 的整体测评能力；两者通过 API 互通，松耦合。
- 不做 IM 机器人端的完整应用（仅提供 webhook 入口；机器人适配是用户侧的事）。

## 反目标（即使"能用"也算失败）

- Agent 能力做成外挂：如果最终产品里人类 UI 能做的事 Agent 做不到（或行为不一致），即失败。
- 归因全自动闭环到"自动确认"：归因 Agent 输出假设，状态机推进必须有人类确认（或显式配置的信任策略），不做无人工介入的自动归因定案。
- 与某一家公司搜索架构强耦合：如果换一个团队接入需要改源码，即失败。

## 约束

- 技术栈复用 QueryJudge 已验证的模式（详见 ../RelevanceEvaluation/README.md 与源码）：
  - pnpm monorepo，Node ≥ 20，pnpm 10。
  - `packages/worker`：Cloudflare Workers + Hono，D1 (SQLite) via Drizzle ORM，KV 会话，Queues 异步任务，Cron 定时任务，zod 校验。
  - `packages/web`：Vue 3 + Vite + Pinia + vue-i18n（中文优先），深色"AI-first"自研组件层风格（参考 QueryJudge v2 的 src/ui，不做成依赖共享，按本项目需要重建）。
  - `packages/mcp`：stdio MCP server，供 Claude Code / Cursor / Codex 等 Agent 使用。
- 凭据安全：搜索源连接器凭据 AES-256-GCM 加密存储，fail-closed（沿用 QueryJudge M6 模式）。
- 租户模型（已确认）：**多租户**，沿用 QueryJudge 的 tenant_id 行级隔离 + 租户中间件 + 首个用户自动成为 tenant_admin 的引导模式。所有表、查询、认证流程、token 权限均按多租户设计。
- 许可证：AGPL v3（与 QueryJudge 一致）。
- 全程 Agent 驱动开发：参考 ../RelevanceEvaluation/docs/superpowers/model-strategy.md 的两模型策略与 superpowers SDD 流程（SPEC/PLAN/高风险终审用 Kimi，实现与评审用 DeepSeek），里程碑级遥测记录。

## 方案（Approaches）

考虑过三条路径：

- **A. Web 优先（QueryJudge 的实际路径）**：先做页面和人工流程，Agent/MCP 最后补。风险：领域逻辑散落 UI 与 service 各处，后期给 Agent 开放能力要返工或双轨漂移；排期压力下 Agent 里程碑最易被砍，产品退化为"带 LLM 标注的工单台"。
- **B. Headless Agent 优先**：主体为 MCP server + API + 队列，Web 只是看板。Agent 深度最高，但人类 triage 与周会看板体验差，而这是 badcase 产品的刚需场景。
- **C. 同栈但 API/MCP 优先的领域建模（选定）**：第一天就把领域动作定义成命令层 API（权限、校验、审计挂在该层），Web UI 与 MCP 工具均为该层的客户端（MCP 工具从动作注册表生成）。Agent 与人类能力对等是结构保证。代价是前期领域建模更重、首个可点击页面稍晚；收益是每个里程碑自动获得 Agent 能力。

选定 C 的原因：产品目标明确"用 Agent 能力做深"，C 用结构而非纪律保证这一点，且最大化复用 QueryJudge 已验证的模式。

## 领域模型（核心设计）

### 命令层（方案 C 的落地方式）

- 所有领域操作定义为 **动作（Action）**：`{ name, input(zod schema), handler, permission, audit }`，集中在动作注册表。
- 任何状态变更/业务操作必须经由动作层 dispatch；禁止 UI 或路由层直接写库。
- Web 路由是动作层的薄封装（REST：POST /actions/<name> 或按资源RESTful映射，实现时定）；MCP server 从动作注册表自动生成工具，schema 由 zod 转换。
- 动作层统一记录审计日志（actor 为人类用户或 Agent token）、统一校验、统一权限。
- 人类在 UI 上点按钮与 Agent 调 MCP 工具执行同一 handler，行为一致。

### 实体

- **Case**：badcase 主体。字段：id、query、来源（manual / webhook / patrol）、状态、严重度、快照引用、当前归因（见下）、负责人、复发计数、时间线（所有动作自动写入）、关联 query 集标签。同类问题自动去重/合并规则（query 精确相同 + 未关闭 → 追加证据而非新建）。
- **Case 状态机**：`new → triaged → attributed → fixing → pending_regression → closed`；`closed → reopened`（复发）。每次迁移是一个动作。失败路径（我的决定）：归因假设被人类拒绝 → `reject_attribution` 动作退回 `triaged`（时间线记录拒绝理由，归因 Agent 可重跑）；回归验证未通过 → 退回 `fixing` 并记录失败证据。`pending_regression → closed` 由回归验证通过后迁移（人类确认或配置的信任策略）。
  - 回归"通过"的判定（我的决定）：对 case 上记录的**失败特征**做规则化校验（例：涉事商品不再出现在 top-k、零结果已消除、类目集中度恢复正常），在新快照上机器评估；可选叠加 LLM 对前后快照 diff 的判定作为辅助证据。`close` 动作默认仍需人类确认（信任策略可放宽）。
  - 复发"同类问题"的判定（我的决定）：v1 用 query 精确匹配 + 规则特征匹配（简单可查）；相似度/embedding 匹配进入 backlog。
- **Snapshot**：query 结果重放快照（时间戳、原始 JSON、渲染字段、快照间 diff 摘要）。补全、巡检、回归共用同一快照机制。
- **PatrolTask（巡检任务）**：分层 query 池（高频 / 敏感 / 活动 / 新词，用户可自定义分层）、Cron 调度、规则检查（零结果、结果数骤降、类目集中度异常等）+ LLM 判定（相关性抽样打分、异常描述生成）、命中自动开 case。历史快照对比用于发现渐变劣化。
- **Attribution（归因）**：类目枚举（分词 / 同义词 / 召回 / 排序 / 数据 / 前端 / 其他），假设文本、置信度、证据列表、playbook 运行记录。归因 Agent 产出假设；`confirm_attribution` 动作必须由人类（或显式信任策略）执行。
- **归因 Playbook**：可配置诊断步骤序列（换分词重放、查同义词命中、召回候选抽样、历史快照对比等），每步产出结构化证据；步骤可由用户按自己搜索架构扩展（配置化，非硬编码）。
- **RegressionRun（回归运行）**：case 修复后自动重放当前快照并与修复前快照对比；可选触发 QueryJudge API 对该 query 集发起一轮相关性测评（配置 QueryJudge 实例地址 + token，qjs 互通为可选功能，未配置时降级为仅快照对比）。
- **SearchConnector（搜索源）**：通用 REST + ES/Solr 预设，JSONPath 响应映射，AES-256-GCM 凭据加密，队列化抓取（沿用 QueryJudge M6 模式）。
- **LLMProvider**：OpenAI 兼容 + Workers AI，按用途配置（巡检判定 / 归因推理 / 描述生成可分模型）。
- **User / Token**：会话登录（沿用 QueryJudge KV session 模式）+ Bearer API token（Agent 用，带权限范围）。审计日志记录所有动作。

### Agent 角色的实现方式

- 补全、巡检、归因、回归均为 Worker 内 Queue/Cron 驱动的任务 + LLM provider 调用，作为"系统 Agent"运行。
- 同时全部能力经 MCP 暴露，外部 Agent（Claude Code 等）可以：拉取待归因 case 列表、执行归因动作、触发巡检、批量 triage —— 即外部 Agent 可作为"远程操作员"参与。
- 信任策略（trust policy，我的决定）：**逐动作的布尔配置**——每个动作可配置为"系统 Agent 可自动执行"或"必须人类确认"。默认值：自动执行 {enrich（补全）、snapshot（快照）、patrol_create（巡检开 case）、regression_run（回归运行）}；必须人类确认 {confirm_attribution、close}。不做通用策略引擎，避免过度设计。人类角色：tenant_admin / member / viewer（比 QueryJudge 的评分员角色体系更简单）。Agent token 带权限范围，映射到允许的动作集合。
- 信任策略的默认配置在上面逐项列出。

### Web UI（主要页面）

- 台账看板：case 列表（按状态/来源/归因类目/严重度过滤），周会视角。
- Case 详情页：时间线、快照对比视图、归因卡片（假设/置信度/证据/确认按钮）、回归结果。
- 巡检管理页：query 池分层、任务调度、命中记录。
- 上报入口页：极简表单（query + 描述），上报后立即展示补全 Agent 抓回的快照。
- 设置页：连接器、LLM provider、信任策略、token 管理。

## 里程碑草图（顺序供计划阶段细化）

M1 脚手架 + 命令层骨架 + 认证/token + 审计；M2 Case 模型 + 状态机 + 快照机制 + 连接器 + **MCP 生成管线骨架**（随首批动作落地，用 2–3 个工具尽早验证"动作注册表 → zod → MCP tool schema"的生成机制，防止方案 C 的核心承诺到后期才验证）；M3 被动通道（表单/API/webhook）+ 补全 Agent；M4 巡检引擎 + 分层 query 池 + LLM 判定；M5 归因 Agent + playbook + 确认流；M6 回归验证 + 复发检测 + QueryJudge 互通（可选，**以一个验证 QueryJudge 现有 API 能否完整驱动"创建轮次 → 轮询完成 → 拉取指标"流程的小型 spike 开始**，缺口记入 QueryJudge backlog，同一 owner）；M7 MCP 工具全覆盖 + 打磨；M8 运营报表 + 数据导出 + 打磨。

## 快照规模与保留策略（我的决定）

默认保留策略：每个 case 与每个巡检 query 各保留最近 10 个快照（可配置），配 Cron 清理任务。按预期规模（数百个活跃 case、每周数千次巡检重放）D1 足够；单个快照原始 JSON 超出 D1 行限制时可分块或转 R2（builder 可灵活处理）。保留策略是一等需求，不放 backlog。

## 留给 Builder 的

- 产品显示名与品牌（仓库名 SearchBadcase；显示名 builder 可提议）。
- 动作层的具体 REST 路由形态（动作风格 vs RESTful 映射）。
- UI 组件层的具体取舍（参考 QueryJudge v2 风格，独立实现）。
- playbook 各诊断步骤的具体实现细节与默认配置。
- 去重/合并规则的默认阈值。
- 数据库 schema 细节、索引、迁移策略。
- 里程碑划分与每里程碑验收标准的细化（计划阶段处理）。
