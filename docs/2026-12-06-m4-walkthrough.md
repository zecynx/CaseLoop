# M4 本地端到端走查记录（2026-12-06）

环境：本机 `wrangler dev`（Miniflare 本地 D1 / KV / Queue / ASSETS）、`pnpm --filter web build` 与 `pnpm --filter web dev`、本地搜索 / LLM stub `http://127.0.0.1:8901`（`GET /search` 返回 `{"data":[...]}`；`POST /v1/chat/completions` 返回 OpenAI 形状的 JSON）。本地迁移已执行到 `0003`（`llm_providers` / `patrol_*`）。

> 走查数据、`.dev.vars` 与 `.wrangler` 本地状态均未提交。token / apiKey 明文没有出现在本记录中。
>
> 本次执行环境没有可用的桌面浏览器，未进行浏览器内的组件渲染 / 点击验证。替代证据：在运行中的 `wrangler dev`（8787）与 Vite dev server（5173 被占用，Vite 自动选到 5174）上直接探测 `/patrol`、`/admin/llm-providers`（均 200），并调用两个页面实际使用的同一组 `apiAction` 验证页面背后的动作链路。`pnpm --filter web build` 只证明可构建，不执行页面逻辑；浏览器级渲染仍是本记录未覆盖的残余 gap。
>
> M4 没有 run 列表动作或页面；`patrol_runs` 的 run 统计通过 `wrangler d1 execute DB --local` 直接查询（本地走查专用），其余链路全部经公开动作实测。

## 1. Bootstrap 与连接器

```text
POST /api/auth/register  {"email":"m4-walkthrough@caseloop.test", ...}
{"ok":true}
GET /api/auth/me
{"user":{"name":"M4 Walkthrough Admin"},"tenant":{"name":"M4 Walkthrough Admin 的团队"},"role":"tenant_admin"}
```

```text
POST /api/actions/connector.create
{"name":"M4 Local Stub","type":"generic","endpoint":"http://127.0.0.1:8901/search", ...}
→ {"id":"99dc750d-…","name":"M4 Local Stub","authConfig":{"type":"none","value":"••••"}, ...}

POST /api/actions/connector.test  {"id":"99dc750d-…","query":"蓝牙耳机"}
→ {"ok":true,"itemCount":3,"sample":[{"item_id":"sku-1","title":"蓝牙耳机 主动降噪","category":"耳机"}, ...]}
```

## 2. LLM Provider（桩）

```text
POST /api/actions/llmProvider.create
{"name":"M4 Stub LLM","purpose":"patrol","type":"openai_compat",
 "baseUrl":"http://127.0.0.1:8901/v1","model":"stub-chat","apiKey":"stub-key"}
→ {"id":"9d1e5c15-…","purpose":"patrol","type":"openai_compat",
   "baseUrl":"http://127.0.0.1:8901/v1","model":"stub-chat","hasApiKey":true,"enabled":true}

POST /api/actions/llmProvider.list {}
→ [{"name":"M4 Stub LLM","purpose":"patrol","type":"openai_compat","model":"stub-chat","hasApiKey":true}]

POST /api/actions/llmProvider.test  {"id":"9d1e5c15-…"}
→ HTTP 502 {"error":"llm_call_failed"}          # 修复前（见「发现的问题」）
→ 修复后（Task 10）：HTTP 200 {"ok":true}       # 复核证据见 §10
```

> 上面两行是同一调用的修复前后对比：502 记录 pre-fix 状态与失败模式，Task 10 修复后返回 `HTTP 200 {"ok":true}`，stub 也收到了 `/chat/completions`（§10）。

provider 的 DTO 不返回 apiKey；`hasApiKey` 为 `true`，数据库中的 `api_key` 是 `enc:v1:…` 密文（长度为密文，不是明文）。

修复前这一项没有按预期成功：同一个 `baseUrl` 用 `curl POST /v1/chat/completions` 可以直接拿到 200；但 worker 发出的请求没有到达 stub（stub 日志中没有任何 `/chat/completions` 记录）。根因与修复见文末「发现的问题（concern）」及 §10。

## 3. 分层 query 池与巡检任务

```text
POST /api/actions/patrolQuery.create {"query":"蓝牙耳机","layer":"core"}       → {"id":"520f5e98-…","layer":"core"}
POST /api/actions/patrolQuery.create {"query":"empty 蓝牙耳机","layer":"core"} → {"id":"131a1092-…","layer":"core"}
POST /api/actions/patrolQuery.create {"query":"运动耳机","layer":"longtail"}   → {"id":"386d6b21-…","layer":"longtail"}

POST /api/actions/patrolTask.create {"name":"bad","connectorId":"99dc750d-…","layers":["core"],"intervalMinutes":4}
→ HTTP 400 {"error":"invalid_params", "issues":[{"path":["intervalMinutes"],"minimum":5,...}]}

POST /api/actions/patrolTask.create
{"name":"core hourly patrol","connectorId":"99dc750d-…","layers":["core"],
 "intervalMinutes":60,"ruleConfig":{"zeroResults":true,"resultCountDropPct":50},"llmJudge":false}
→ {"id":"110a1d87-…","enabled":true,"intervalMinutes":60,
   "ruleConfig":{"zeroResults":true,"resultCountDropPct":50},
   "llmJudge":false,"sampleSize":10,"llmThreshold":2,
   "lastRunAt":null,"nextRunAt":"2026-12-06T04:03:28.000Z"}
```

`nextRunAt = createdAt + 60 分钟`，符合「新任务先等一个完整间隔」的实现。

## 4. 手动运行：run → hits → case

```text
POST /api/actions/patrolTask.run {"id":"110a1d87-…"}
→ {"ok":true,"enqueued":true}

（约 3 秒后）POST /api/actions/patrolTask.get {"id":"110a1d87-…"}
→ {"lastRunAt":"2026-12-06T03:03:33.000Z","nextRunAt":"2026-12-06T04:03:28.000Z"}

POST /api/actions/patrolHit.list {"limit":50}
→ [{"rule":"zero_results","query":"empty 蓝牙耳机","detail":"结果数为 0",
    "caseId":"de079b0e-…","createdAt":"2026-12-06T03:03:33.000Z"}]
```

手动 run 不改 `nextRunAt`，只更新 `lastRunAt`；只有 `empty 蓝牙耳机` 命中（正常 query 在本轮没有规则命中）。

```text
POST /api/actions/case.get {"id":"de079b0e-…"}
→ {"id":"de079b0e-…","query":"empty 蓝牙耳机","source":"patrol","severity":"medium","status":"new",
   "description":"empty 蓝牙耳机：结果数为 0",
   "events":[
     {"kind":"evidence","payload":{"patrol":true,
       "hits":[{"rule":"zero_results","detail":"结果数为 0"}],
       "snapshotId":"9bddbd87-…"}},
     {"kind":"snapshot","payload":{"trigger":"enrichment","snapshotId":"bcf6ef7e-…","itemCount":0}},
     {"kind":"evidence","payload":{"type":"enrichment","snapshotId":"bcf6ef7e-…","itemCount":0}}
   ]}
```

`source` 为 `patrol`；巡检证据先写入，随后 `case.create` 的 `case-enrich` 消息又补了 enrichment 快照 / 证据。描述是模板兜底，不是 LLM 生成（原因见 concern）。

run 统计（D1 直查）：

```text
select status,stats from patrol_runs order by started_at desc limit 1;
→ status=completed
  stats={"queries":2,"hits":1,"casesCreated":1,"deduped":0,"errors":0,"llmError":"llm_call_failed"}
```

## 5. trust confirm：hit 无 case

```text
POST /api/actions/trust.set {"action":"patrol.openCase","trust":"confirm"}
→ {"action":"patrol.openCase","trust":"confirm"}
POST /api/actions/trust.list {}
→ {"action":"patrol.openCase","trustDefault":"auto","trust":"confirm","overridden":true}

POST /api/actions/patrolTask.run {"id":"110a1d87-…"}   → {"ok":true,"enqueued":true}
POST /api/actions/patrolHit.list {"limit":100}
→ [
    {"rule":"zero_results","query":"empty 蓝牙耳机","caseId":null,
     "createdAt":"2026-12-06T03:03:52.000Z"},
    {"rule":"zero_results","query":"empty 蓝牙耳机","caseId":"de079b0e-…",
     "createdAt":"2026-12-06T03:03:33.000Z"}
  ]
```

confirm 轮的新 hit `caseId` 为 `null`，没有新建 case；上一轮 auto 的 hit 仍关联既有 case。该轮统计为 `{"queries":2,"hits":1,"casesCreated":0,"deduped":0}`。切回 `auto`：

```text
POST /api/actions/trust.set {"action":"patrol.openCase","trust":"auto"}
POST /api/actions/trust.list {}
→ {"action":"patrol.openCase","trustDefault":"auto","trust":"auto","overridden":true}
```

## 6. LLM 故障降级

先把任务改为 `llmJudge = true`，禁用 provider，再新增一条会产生命中（零结果）的 query：

```text
POST /api/actions/patrolTask.update {"id":"110a1d87-…","llmJudge":true,"sampleSize":5,"llmThreshold":2}
→ {"llmJudge":true,"sampleSize":5,"llmThreshold":2}
POST /api/actions/llmProvider.update {"id":"9d1e5c15-…","enabled":false}
→ {"enabled":false}
POST /api/actions/patrolQuery.create {"query":"empty 降级测试","layer":"core"}
→ {"query":"empty 降级测试","layer":"core"}

POST /api/actions/patrolTask.run {"id":"110a1d87-…"}   → {"ok":true,"enqueued":true}
POST /api/actions/patrolHit.list {"limit":100}
→ 新增 {"rule":"zero_results","query":"empty 降级测试","caseId":"8989e778-…"}
POST /api/actions/case.get {"id":"8989e778-…"}
→ {"source":"patrol","severity":"medium","description":"empty 降级测试：结果数为 0",
   "events":[evidence(patrol,hits), snapshot(enrichment), evidence(enrichment)]}
```

run 统计：

```text
stats={"queries":3,"hits":2,"casesCreated":1,"deduped":1,"errors":0,"llmError":"llm_not_configured"}
```

结论：provider 未配置时规则照常执行、hits 不丢、case 照常创建（`deduped=1` 是既有空 query 走了去重），run 仍 `completed`；`llmError` 记录 `llm_not_configured`，描述回退模板。这验证了 Review Focus 1 的降级语义。

同一节的健康 provider 路径没有跑通：重新启用上面的 stub provider 后再运行，stub 没有收到任何 `/chat/completions` 请求，run 统计为 `{"…","llmError":"llm_call_failed"}`。见 concern。

> 以上是缺陷发生时的降级记录，保留作为该故障模式的正确行为证据。Task 10 修复后，健康 provider 路径已实测通过（判定 + 描述均到达 stub），证据见 §10；「provider 未配置」时的 `llm_not_configured` 降级语义不变。

## 7. Dispatcher cron 与防重复派发

把任务 `next_run_at` 改到过去（本地走查专用），连续调用两次 `*/5 * * * *` 的本地 scheduled：

```text
update patrol_tasks set next_run_at = unixepoch() - 10 where id = '110a1d87-…';

POST /cdn-cgi/local/explorer/api/local/scheduled?worker=caseloop  {"cron":"*/5 * * * *"}
→ {"success":true,...}
POST /cdn-cgi/local/explorer/api/local/scheduled?worker=caseloop  {"cron":"*/5 * * * *"}
→ {"success":true,...}

select count(*) as runs from patrol_runs;                → 4（调用前 3）
select stats from patrol_runs order by started_at desc limit 1;
→ {"queries":3,"hits":2,"casesCreated":0,"deduped":2,"errors":0,"llmError":"llm_not_configured"}
select next_run_at, unixepoch() as now from patrol_tasks;
→ next_run_at = now + 3600s
```

第一次 tick 派发一条 run 并把 `nextRunAt` 推进 60 分钟；第二次 tick 已看不到到期任务，没有重复 run。`deduped=2` 说明两条空结果 query 都命中了既有未关闭 case 的去重分支。

## 8. 页面路由与页面动作探测

`/patrol` 与 `/admin/llm-providers` 在两种方式下都返回 200：worker 的已构建静态资源（`wrangler dev` 的 `ASSETS` binding + SPA fallback）与 Vite dev server。

```text
# worker（已构建产物，SPA fallback）
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://127.0.0.1:8787/patrol
200 text/html; charset=utf-8
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://127.0.0.1:8787/admin/llm-providers
200 text/html; charset=utf-8

# Vite dev server（5173 被占用，Vite 自动选 5174）
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://localhost:5174/patrol
200 text/html
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://localhost:5174/admin/llm-providers
200 text/html
```

页面逻辑对照（页面源码里的 `apiAction` 与本次实测调用）：

| 页面 | 页面源码调用 | 实测动作 |
| --- | --- | --- |
| `/patrol` | 加载：`patrolQuery.list`、`patrolTask.list`、`connector.list`、`patrolHit.list`；写：`patrolQuery.create/delete`、`patrolTask.create/update/delete/run` | 四个加载动作均 200；创建 query/task、更新 task、立即运行、删除临时 query/task 均 200；hits 与 case 链接来自实测数据 |
| `/admin/llm-providers` | 加载：`llmProvider.list`；写：`llmProvider.create/update/delete/test` | `list` / `create` / `update` / `delete` 均 200；`test` 返回 502 `llm_call_failed`（concern） |

残余 gap：本环境没有桌面/应用内浏览器，因此没有验证组件在真实浏览器中的渲染与点击交互（如巡检任务弹窗、provider 表单的 DOM 状态）。以上证据覆盖路由可达与页面动作链路的服务端行为，不覆盖浏览器级组件渲染；`pnpm --filter web build` 通过只说明可构建。

## 9. 动作注册表

```text
GET /api/actions/meta → {"actions":[…40 个…]}

patrol.*：patrol.openCase、patrolQuery.create/list/delete、
          patrolTask.create/list/get/update/delete/run、patrolHit.list
llmProvider.*：llmProvider.create/list/update/delete/test
```

M3 的 24 个动作 + 11 个巡检动作 + 5 个 LLM Provider 动作 = 40。

## 10. 修复复核：LLM HTTP 调用（Task 10）

**修复内容**

- `packages/worker/src/actions/llm-provider.ts`：改为 `const fetchImpl = ctx.fetchFn; await fetchImpl(...)`。
- `packages/worker/src/domain/llm.ts`：改为 `const fetchImpl = deps.fetchFn; await fetchImpl(...)`。

两处都先用局部变量引用、再以裸函数调用，与 `connector/rest.ts` 的 `fetchSearch(fetchFn, ...)` 约定一致；不再以属性方法形式调用全局 `fetch`（`grep -rn "\.fetchFn(" packages/worker/src` 只剩说明性注释，没有调用）。

**回归测试**

新增的 stub 是普通函数而不是箭头函数：一旦被当作方法调用（`this !== undefined`）就抛出 `Illegal invocation`，因此能复现 workerd 的限制。

```text
pnpm --filter worker exec vitest run test/llm.test.ts test/llm-providers.test.ts
→ 修复后：Test Files 2 passed (2), Tests 38 passed (38)

# 仅回退两处 src 修改（git stash）后重跑同一命令：
FAIL test/llm.test.ts > judgeRelevance > invokes the injected fetch as a bare function, not a method (workerd Illegal invocation guard)
FAIL test/llm-providers.test.ts > llm provider actions > test invokes the injected fetch as a bare function, not a method (workerd Illegal invocation guard)
→ Test Files 2 failed (2), Tests 2 failed | 36 passed (38)
```

全量校验：

```text
pnpm --filter worker test
→ Test Files 29 passed (29), Tests 243 passed (243)
pnpm --filter worker exec tsc --noEmit
→ （无输出，退出码 0）
```

**`wrangler dev` 实测**

环境：隔离的本地持久化目录（重新执行 `0000`–`0003` 迁移，避免复用既有走查数据），`wrangler dev --port 8787`，本地 OpenAI 兼容 stub `http://127.0.0.1:8901`（`POST /v1/chat/completions` 与 `GET /search`）。

```text
POST /api/auth/register {"email":"m4-fix@caseloop.test", ...} → {"ok":true}
POST /api/actions/llmProvider.create
{"name":"M4 Live Stub LLM","purpose":"patrol","type":"openai_compat",
 "baseUrl":"http://127.0.0.1:8901/v1","model":"stub-chat","apiKey":"stub-key"}
→ {"id":"ce92fd7d-…","hasApiKey":true,"enabled":true}

POST /api/actions/llmProvider.test {"id":"ce92fd7d-…"}
→ HTTP 200 {"ok":true}

stub 日志：
2026-12-06T03:14:33.140Z POST /v1/chat/completions
body={"model":"stub-chat","messages":[{"role":"user","content":"ping"}],"max_tokens":8}
```

巡检 LLM 判定 / 描述链路（stub 评分返回 `[0,0]`，描述返回固定中文文本）：

```text
POST /api/actions/patrolTask.run {"id":"d4af0c15-…"} → {"ok":true,"enqueued":true}
POST /api/actions/patrolHit.list {"limit":10}
→ [{"rule":"llm_low_relevance",
    "detail":"LLM 相关性平均分 0.00（阈值 2，评分 0/0）","caseId":"fb90f34a-…"}]

POST /api/actions/case.get {"id":"fb90f34a-…"}
→ {"source":"patrol","description":"M4 修复验证：巡检 LLM 描述成功", ...}

stub 日志（两次调用均到达）：
… POST /v1/chat/completions  system=相关性评分，user=```json {"query":"蓝牙耳机","items":[…]}```
… POST /v1/chat/completions  system=异常描述，user=```json {"query":"蓝牙耳机","hits":[…]}```

select status, stats from patrol_runs order by started_at desc limit 1;
→ status=completed
  stats={"queries":1,"hits":1,"casesCreated":1,"deduped":0,"errors":0}
```

`wrangler dev` 日志中没有 `Illegal invocation`（`grep -ci "illegal invocation" → 0`）。结论：§2 的 `llmProvider.test` 502 与 §6 健康 provider 的 `llmError:"llm_call_failed"` 都是该缺陷的表现；修复后 happy path 已通过，而 §6 中 provider 未配置时的降级行为保持不变。

## 发现的问题（concern，已在 Task 10 修复）

### LLM HTTP 调用在 Workers 运行时触发 `Illegal invocation`

**症状**

- 健康的本地 OpenAI 兼容 stub（`curl POST /v1/chat/completions` 返回 200）下，`llmProvider.test` 恒返回 `502 {"error":"llm_call_failed"}`。
- 巡检启用/未启用 `llmJudge` 时，只要 provider 存在并需要描述/评分，run 统计都会记录 `llmError: "llm_call_failed"`；描述回退模板，规则与 case 链路不受影响。
- stub 日志确认 worker 从未发出 `/chat/completions` 请求；规则抓取 `/search` 正常。

**根因（临时插桩，已还原）**

在 `llmProvider.test` 的 catch 临时打印错误后得到：

```text
TypeError: Illegal invocation: function called with incorrect `this` reference.
    at Object.handler (.../src/actions/llm-provider.ts:392:34)
    at async dispatchAction (.../src/actions/dispatch.ts:100:18)
```

`ctx.fetchFn(url, ...)` 是以属性方法方式调用全局 `fetch`，`this` 变成 `ctx`；workerd 的 `fetch` 不接受这种 receiver，直接抛 `Illegal invocation`。同一模式存在于：

- `packages/worker/src/actions/llm-provider.ts:392`（`llmProvider.test`）；
- `packages/worker/src/domain/llm.ts:110`（`deps.fetchFn(url, ...)`，巡检的 `judgeRelevance` / `describeAnomaly` 都走这里）。

连接器路径不受影响：`fetchSearch(fetchFn, ...)` 在函数内以裸调用 `fetchFn(...)` 执行，`this` 正确。

**为什么测试没拦住**

`llm.test.ts` / `llm-providers.test.ts` 注入的是普通 stub 函数，任何 `this` 都能调用；`wrangler dev` 与生产 workerd 的全局 `fetch` 才暴露该限制。

**影响与建议**

- 影响 `llmProvider.test` 页面/动作，以及所有 `openai_compat` 的巡检 LLM 判定与描述；workers_ai 走 `env.AI` binding，不走该 fetch 路径（本次未验证）。
- **修复（2026-12-06，Task 10）**：两处调用均改为先取局部变量再裸调用（与 `connector/rest.ts` 一致），并补充了「被当作方法调用即抛 `Illegal invocation`」的回归测试。`wrangler dev` 下 `llmProvider.test`、巡检判定与描述均已实测通过（§10）。修复前的「未修改生产代码」说明保留为历史记录。

## 结论

- provider 创建 / 列表 / 更新 / 删除与 `hasApiKey` 脱敏、patrol 任务 CRUD、分层 query 池、`patrolTask.run` → run → hits → case 链路均已实测。
- 命中自动开 case（source `patrol`，含 `evidence {patrol:true,hits,snapshotId}` 与补全事件），同 query 未关闭 case 走 M2 去重；`trust confirm` 时新 hit 的 `caseId` 为 `null` 且不建 case。
- LLM 未配置时规则照常、run 仍 completion，`stats.llmError` 记录降级原因，描述回退模板（Review Focus 1 验证通过）。
- dispatcher 先推进 `nextRunAt` 再入队：连续两次 tick 只产生一条 run（Review Focus 4 验证通过）。
- `/patrol` 与 `/admin/llm-providers` 路由可达（worker 构建产物与 Vite dev server 均 200），页面背后的动作已实测；浏览器级组件渲染未验证。
- **发现 1 个生产级 concern：LLM fetch 的 `Illegal invocation`**，导致 `openai_compat` 的 `llmProvider.test` 与巡检 LLM 判定/描述在 workerd 中恒失败；**已在 Task 10 修复并完成 workers 运行时实测（§10）**。其余链路无缺陷暴露。
