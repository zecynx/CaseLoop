# M5 本地端到端走查记录（2026-12-07）

环境：本机 `wrangler dev --port 8787`（隔离的本地持久化目录，Miniflare 本地 D1 / KV / Queue / ASSETS）、`pnpm --filter web build` 产物与 `pnpm --filter web dev`（5173 已被占用，Vite 自动使用 5174）、本地搜索 / LLM stub `http://127.0.0.1:8901`（`GET /search` 返回 `{"data":[...]}`；`POST /v1/chat/completions` 返回 OpenAI 形状的 JSON）。本地迁移已执行 `0000`–`0004`（含 M5 的 `playbooks` / `attribution_runs`）。

> 走查数据、`.dev.vars` 与本地持久化目录均未提交；token / API key 明文没有出现在本记录中。
>
> 本次执行环境没有可用的桌面浏览器，未进行浏览器内的组件渲染 / 点击验证。替代证据：在运行中的 `wrangler dev`（8787）与 Vite dev server（5174）上直接探测 `/cases`、`/cases/:id`、`/admin/llm-providers`、`/admin/trust`（均 200），并调用 case 详情页实际使用的同一组 `apiAction` 验证页面背后的动作链路。`pnpm --filter web build` 只证明可构建，不执行页面逻辑；浏览器级渲染仍是本记录未覆盖的残余 gap。
>
> 本地 stub 的 chat completion 固定返回 `{"category":"排序","confidence":78,"hypothesis":"排序权重偏低：高相关商品被低相关商品挤出前排，建议核查排序模型特征。","evidenceRefs":["latest_snapshot","query_features"]}`；每次 `/search` 交替返回 2/3 条 item，使快照 diff 有内容。`attribution_runs` 的完整 steps 通过 `wrangler d1 execute DB --local` 直接查询（本地走查专用），其余链路全部经公开动作实测。

## 1. Bootstrap、连接器与 Provider

```text
POST /api/auth/register {"email":"m5-walkthrough@caseloop.test", ...}
{"ok":true}
GET /api/auth/me
{"user":{"name":"M5 Walkthrough Admin"},"tenant":{"name":"M5 Walkthrough Admin 的团队"},"role":"tenant_admin"}

POST /api/actions/connector.create
{"name":"M5 Local Stub","type":"generic","endpoint":"http://127.0.0.1:8901/search", ...}
→ {"id":"eab90fa4-…","authConfig":{"type":"none","value":"••••"}, ...}

POST /api/actions/connector.test {"id":"eab90fa4-…","query":"蓝牙耳机"}
→ {"ok":true,"itemCount":3,"sample":[{"item_id":"sku-1-1","title":"蓝牙耳机 样品 1","category":"耳机"}, ...]}
```

```text
POST /api/actions/llmProvider.create
{"name":"M5 Attribution Stub","purpose":"attribution","type":"openai_compat",
 "baseUrl":"http://127.0.0.1:8901/v1","model":"stub-chat"}
→ {"id":"1b997b75-…","purpose":"attribution","type":"openai_compat",
   "model":"stub-chat","hasApiKey":false,"enabled":true}

POST /api/actions/llmProvider.test {"id":"1b997b75-…"}
→ HTTP 200 {"ok":true}

POST /api/actions/playbook.get {}
→ {"id":"04bd6eb7-…","name":"默认 playbook","isDefault":true,
   "steps":[{"type":"latest_snapshot","enabled":true},
            {"type":"snapshot_diff","enabled":true},
            {"type":"query_features","enabled":true},
            {"type":"case_history","enabled":true},
            {"type":"llm_hypothesis","enabled":true}]}
```

`playbook.get` 首次调用触发租户默认 playbook 懒种子；provider 没有 apiKey，DTO 只暴露 `hasApiKey: false`。

## 2. 场景 1：new → triaged 自动归因 → confirm → attributed

建 case 后等待补全快照，再手动补两份快照，使 `snapshot_diff` 可以产出证据：

```text
POST /api/actions/case.create
{"query":"蓝牙耳机 延迟","description":"用户反馈前三条均为低相关配件","severity":"high"}
→ {"id":"d6d0d585-…","status":"new","source":"manual","currentAttributionId":null}

POST /api/actions/snapshot.capture
{"connectorId":"eab90fa4-…","query":"蓝牙耳机 延迟","caseId":"d6d0d585-…",
 "trigger":"manual"}
→ {"id":"aa503b12-…","items":[3 条],"diffSummary":{"added":["sku-3-1",...],
   "removed":["sku-2-1","sku-2-2"],"total":{"before":2,"after":3}}}
（间隔约 1.2 秒后再抓一份）
→ {"id":"3a9b3113-…","items":[2 条],"diffSummary":{"total":{"before":3,"after":2}}}
```

```text
POST /api/actions/case.transition {"id":"d6d0d585-…","to":"triaged"}
→ {"id":"d6d0d585-…","status":"triaged","currentAttributionId":null}

（约 2 秒后）POST /api/actions/case.get {"id":"d6d0d585-…"}
→ {"status":"triaged","currentAttributionId":null,
   "pendingAttribution":{"id":"9f362835-…","category":"排序","confidence":78,
     "hypothesis":"排序权重偏低：高相关商品被低相关商品挤出前排，建议核查排序模型特征。",
     "status":"proposed","proposedBy":"agent",
     "evidence":{"refs":["latest_snapshot","query_features"],
       "steps":[{"step":"latest_snapshot","status":"completed"}, ...]}},
   "latestAttributionRun":{"id":"8434be0f-…","status":"completed","llmError":null},
   "events":[… {"kind":"attribution","actorType":"system",
     "payload":{"attributionId":"9f362835-…","category":"排序","confidence":78,
                "runId":"8434be0f-…"}} …]}
```

`pendingAttribution.status` 为 `proposed`，`proposedBy` 为 `agent`，case 仍为 `triaged`，时间线新增 system actor 的 `attribution` 事件。确认：

```text
POST /api/actions/case.confirmAttribution {"caseId":"d6d0d585-…"}
→ {"id":"d6d0d585-…","status":"attributed",
   "currentAttributionId":"9f362835-…",
   "currentAttribution":{"id":"9f362835-…","category":"排序","status":"confirmed"}}

POST /api/actions/attribution.list {"caseId":"d6d0d585-…"}
→ [{"id":"9f362835-…","category":"排序","status":"confirmed","proposedBy":"agent"}]
```

确认后 `pendingAttribution` 消失，时间线同时出现 `triaged → attributed` 的 transition 事件与带 `confirmedBy` 的 attribution 事件。

## 3. 场景 2：拒绝提案、状态不动、理由事件与重跑

```text
POST /api/actions/case.create
{"query":"运动耳机 防水","description":"户外场景结果不相关","severity":"medium"}
→ {"id":"c028814f-…","status":"new"}
（补全 + 两份快照后）
POST /api/actions/case.transition {"id":"c028814f-…","to":"triaged"}
→ {"status":"triaged"}

（约 3 秒后）case.get → pendingAttribution {
  "id":"e6363a31-…","category":"排序","status":"proposed",
  "evidence":{"steps":[{"step":"latest_snapshot"},{"step":"snapshot_diff"},
                       {"step":"query_features"},{"step":"case_history"}]}}

POST /api/actions/case.rejectAttribution
{"caseId":"c028814f-…","reason":"假设与当前证据不符，重新收集快照后再判断"}
→ {"id":"c028814f-…","status":"triaged","currentAttributionId":null}

POST /api/actions/case.get {"id":"c028814f-…"}
→ {"status":"triaged","pendingAttribution":null,
   "latestAttributionRun":{"id":"c158aadf-…","status":"completed"},
   "events":[… {"kind":"attribution","payload":{
     "attributionId":"e6363a31-…","reason":"假设与当前证据不符，重新收集快照后再判断"}} …]}

POST /api/actions/attribution.list {"caseId":"c028814f-…"}
→ [{"id":"e6363a31-…","category":"排序","status":"rejected","proposedBy":"agent"}]
```

拒绝后 case 仍为 `triaged`，没有 transition 事件；提案变 `rejected`，理由只进时间线事件。

重跑前用 `playbook.update` 关闭 `snapshot_diff`，验证配置化 playbook：

```text
POST /api/actions/playbook.update
{"steps":[{"type":"latest_snapshot","enabled":true},
          {"type":"snapshot_diff","enabled":false},
          {"type":"query_features","enabled":true},
          {"type":"case_history","enabled":true},
          {"type":"llm_hypothesis","enabled":true}]}
→ {"id":"04bd6eb7-…","steps":[…"snapshot_diff":{"enabled":false}…]}

POST /api/actions/playbook.update
{"steps":[… {"type":"llm_hypothesis","enabled":false}]}
→ HTTP 400 {"error":"invalid_params",
   "issues":[{"message":"llm_hypothesis cannot be disabled","path":["steps",4,"enabled"]}]}

POST /api/actions/attribution.run {"caseId":"c028814f-…"}
→ {"enqueued":true}
（约 2 秒后）case.get
→ {"status":"triaged",
   "pendingAttribution":{"id":"4ba1505a-…","category":"排序","status":"proposed",
     "evidence":{"steps":[{"step":"latest_snapshot"},{"step":"query_features"},
                          {"step":"case_history"}]}},
   "latestAttributionRun":{"id":"c64286ef-…","status":"completed"}}
```

被禁用的 `snapshot_diff` 不再出现在新提案的证据步骤中。随后把 playbook 恢复为默认全开。

```text
POST /api/actions/attribution.run {"caseId":"<已 attributed 的 case>"}
→ HTTP 400 {"error":"invalid_params"}
```

## 4. 场景 3：purpose=attribution 未配置 → run failed、状态不动

禁用 attribution provider 后新建 case 并进入 triaged：

```text
POST /api/actions/llmProvider.update {"id":"1b997b75-…","enabled":false}
→ {"id":"1b997b75-…","purpose":"attribution","enabled":false}

POST /api/actions/case.create
{"query":"降级归因测试","description":"验证无 attribution provider 时的 run 语义","severity":"low"}
→ {"id":"db58af81-…","status":"new"}
POST /api/actions/case.transition {"id":"db58af81-…","to":"triaged"}
→ {"status":"triaged"}

（约 2 秒后）case.get
→ {"status":"triaged","currentAttributionId":null,"pendingAttribution":null,
   "latestAttributionRun":{"id":"00d93cd3-…","status":"failed",
                           "llmError":"llm_not_configured"},
   "events":[… {"kind":"evidence","payload":{
     "type":"attribution_failed","reason":"归因 LLM 调用失败",
     "runId":"00d93cd3-…","llmError":"llm_not_configured"}} …]}

POST /api/actions/attribution.list {"caseId":"db58af81-…"}
→ []
```

run 记 `failed` + `llm_not_configured`，case 状态保持 `triaged`，没有写入空提案。D1 的 run steps 也显示证据步骤被隔离（无快照时 `latest_snapshot` / `snapshot_diff` 为 skipped，`query_features` / `case_history` 完成）。随后重新启用 provider。

## 5. 场景 4：手动归因 submitAttribution → confirm

同样在 provider 禁用时进入 triaged（自动 run 失败），再提交人类假设：

```text
POST /api/actions/case.create
{"query":"手动归因测试","description":"人工已有明确判断","severity":"medium"}
→ {"id":"322dd06e-…","status":"new"}
POST /api/actions/case.transition {"id":"322dd06e-…","to":"triaged"}
（自动 run failed，status 仍 triaged）

POST /api/actions/case.submitAttribution
{"caseId":"322dd06e-…","category":"召回",
 "hypothesis":"同款高相关商品未进入召回集合，疑似索引缺失。",
 "confidence":60,"evidence":{"note":"人工复核前 20 条结果"}}
→ {"id":"dcce5112-…","category":"召回","status":"proposed",
   "proposedBy":"human","confidence":60,
   "evidence":{"note":"人工复核前 20 条结果"}}

POST /api/actions/case.get {"id":"322dd06e-…"}
→ {"status":"triaged",
   "pendingAttribution":{"id":"dcce5112-…","proposedBy":"human",
                         "status":"proposed","category":"召回"},
   "latestAttributionRun":{"id":"df902404-…","status":"failed",
                           "llmError":"llm_not_configured"}}

POST /api/actions/case.confirmAttribution {"caseId":"322dd06e-…"}
→ {"status":"attributed",
   "currentAttribution":{"id":"dcce5112-…","proposedBy":"human",
                         "category":"召回","status":"confirmed"}}
```

`submitAttribution` 只追加提案，不改变 case 状态；confirm 的语义与 Agent 提案一致。重新启用 provider。

## 6. 场景 5：reopened → triaged 清空 currentAttributionId + 自动重归因

把场景 1 已归因的 case 走完整生命周期：

```text
POST /api/actions/case.transition {"id":"d6d0d585-…","to":"fixing"}
→ {"status":"fixing","currentAttributionId":"9f362835-…","recurrenceCount":0}
POST /api/actions/case.transition {"id":"d6d0d585-…","to":"pending_regression"}
→ {"status":"pending_regression","currentAttributionId":"9f362835-…"}
POST /api/actions/case.transition {"id":"d6d0d585-…","to":"closed"}
→ {"status":"closed","currentAttributionId":"9f362835-…"}
POST /api/actions/case.transition {"id":"d6d0d585-…","to":"reopened"}
→ {"status":"reopened","currentAttributionId":"9f362835-…","recurrenceCount":1}

POST /api/actions/case.transition {"id":"d6d0d585-…","to":"triaged"}
→ {"status":"triaged","currentAttributionId":null,"recurrenceCount":1}

（约 2 秒后）case.get
→ {"status":"triaged","currentAttributionId":null,"recurrenceCount":1,
   "pendingAttribution":{"id":"13dab291-…","category":"排序",
                         "status":"proposed","proposedBy":"agent"},
   "latestAttributionRun":{"id":"2c912aea-…","status":"completed"},
   "events":[… {"fromStatus":"closed","toStatus":"reopened"},
             {"fromStatus":"reopened","toStatus":"triaged"} …]}

POST /api/actions/attribution.list {"caseId":"d6d0d585-…"}
→ [{"id":"13dab291-…","status":"proposed","proposedBy":"agent"},
   {"id":"9f362835-…","status":"confirmed","proposedBy":"agent"}]
```

`reopened` 时 `currentAttributionId` 仍指向旧确认归因；进入 `triaged` 后被清空。旧归因行保持 `confirmed` 作为历史，自动重跑产生新提案。`recurrenceCount` 在 `closed → reopened` 时 +1。

## 7. Trust 默认值与动作注册表

```text
POST /api/actions/trust.list {}
→ {"rows":[…
   {"action":"case.submitAttribution","trustDefault":"auto","trust":"auto"},
   {"action":"case.confirmAttribution","trustDefault":"confirm","trust":"confirm"},
   {"action":"case.rejectAttribution","trustDefault":"confirm","trust":"confirm"},
   {"action":"attribution.run","trustDefault":"auto","trust":"auto"},
   {"action":"attribution.list","trustDefault":"auto","trust":"auto"},
   {"action":"playbook.get","trustDefault":"auto","trust":"auto"},
   {"action":"playbook.update","trustDefault":"auto","trust":"auto"} …]}
```

`GET /api/actions/meta` 返回 44 个动作。M5 实际新增注册的是 `attribution.run`、`attribution.list`、`playbook.get`、`playbook.update`；M2 已有的 `case.submitAttribution` / `case.confirmAttribution` / `case.rejectAttribution` 在 M5 原地适配（confirm 只收 `caseId`、reject 理由必填）。因此 README 的动作总数是 44，而不是计划早期估算的 47。

## 8. 页面路由与页面动作探测

四个路由在 worker 构建产物（SPA fallback）与 Vite dev server 上都可达：

```text
# worker（已构建产物）
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://127.0.0.1:8787/cases
200 text/html; charset=utf-8
curl … http://127.0.0.1:8787/cases/d6d0d585-…
200 text/html; charset=utf-8
curl … http://127.0.0.1:8787/admin/llm-providers
200 text/html; charset=utf-8
curl … http://127.0.0.1:8787/admin/trust
200 text/html; charset=utf-8

# Vite dev server（5173 被占用，实际 5174）
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://localhost:5174/cases
200 text/html
curl … http://localhost:5174/cases/d6d0d585-…
200 text/html
curl … http://localhost:5174/admin/llm-providers
200 text/html
curl … http://localhost:5174/admin/trust
200 text/html
```

页面逻辑对照（页面源码里的 `apiAction` 与本次实测调用）：

| 页面 | 页面源码调用 | 实测动作 |
| --- | --- | --- |
| `/cases` | 加载：`case.list`（含 `status=triaged` 待归因过滤）；写：`case.create` | 本次实测 `case.create`、`case.list`、`case.get` 均 200；待归因过滤使用同一动作的 `status` 参数 |
| `/cases/:id` | 加载：`case.get`、`snapshot.list`、`attribution.list`；写：`case.transition`、`case.submitAttribution`、`case.confirmAttribution`、`case.rejectAttribution`、`attribution.run`、`snapshot.capture` | 全部动作均实测 200；归因卡片读取 `case.get.pendingAttribution` / `latestAttributionRun` |
| `/admin/llm-providers` | 加载：`llmProvider.list`；写：`llmProvider.create/update/delete/test` | `list` / `create` / `update` / `test` 均 200；provider DTO 不返回 apiKey |
| `/admin/trust` | 加载：`trust.list`；写：`trust.set` | `trust.list` 返回 M5 动作默认值；本次未修改 trust 覆盖 |

残余 gap：本环境没有桌面/应用内浏览器，因此没有验证组件在真实浏览器中的渲染与点击交互（归因卡片、拒绝理由弹窗、待归因过滤 chip 的 DOM 状态）。以上证据覆盖路由可达与页面动作链路的服务端行为，不覆盖浏览器级组件渲染；`pnpm --filter web build` 通过只说明可构建。

## 9. run 记录（D1 直查）

```text
select status, llm_error, attribution_id, substr(steps,1,160)
from attribution_runs order by started_at desc limit 5;
→ completed  llm_error=null                attribution_id=13dab291-…  steps 以 latest_snapshot completed 开头
→ failed     llm_error=llm_not_configured  attribution_id=null         steps 以最新快照 completed 开头
→ failed     llm_error=llm_not_configured  attribution_id=null         steps 以 latest_snapshot skipped("无可用快照") 开头
→ completed  llm_error=null                attribution_id=4ba1505a-…
→ completed  llm_error=null                attribution_id=e6363a31-…

select c.query, a.category, a.status, a.proposed_by
from attributions a join cases c on c.id=a.case_id order by a.created_at, a.rowid;
→ 蓝牙耳机 延迟 / 排序 / confirmed / agent
→ 运动耳机 防水 / 排序 / rejected  / agent
→ 运动耳机 防水 / 排序 / proposed  / agent
→ 手动归因测试 / 召回 / confirmed / human
→ 蓝牙耳机 延迟 / 排序 / proposed  / agent
```

每次 run 都有独立的 `attribution_runs` 行；提案行按 case 维度保留历史（含被拒绝的行）。

## 10. 全量验证

```text
$ pnpm -r test
packages/mcp test:  Test Files  3 passed (3), Tests 10 passed (10)
packages/web test:  Test Files  3 passed (3), Tests 11 passed (11)
packages/worker test: Test Files 33 passed (33), Tests 309 passed (309)

$ pnpm --filter web build
vite v7.3.8 building client environment for production...
✓ 96 modules transformed.
dist/index.html 0.46 kB / dist/assets/index-*.css 38.43 kB / dist/assets/index-*.js 304.62 kB
✓ built in 809ms
```

## 发现的问题（concern，未修改生产代码）

### 1. `attribution_failed` 的 reason 文案不区分「未配置」与「调用失败」

场景 3 中 `latestAttributionRun.llmError` 为 `llm_not_configured`，但时间线事件的 `reason` 固定写成「归因 LLM 调用失败」（`packages/worker/src/attribution/consumer.ts` 的 `LLM_FAILED_REASON`）。`llmError` 字段是准确的，只是给人看的 reason 把「没有 provider」误述成「调用失败」。这是 Task 6 已记录的 parked minor，本次走查再次观察到，未修改。

### 2. 手动确认后仍显示「最近一次 run 失败」提示

场景 4 结束时 case 已是 `attributed` 且有 `currentAttribution`，但 `latestAttributionRun` 仍是之前自动 run 的 `failed`。`CaseDetailPage.vue` 的失败提示只判断 `latestRunFailed`（当前源码约 1159 行），不判断是否已有 `currentAttribution` / `pendingAttribution`，因此人工确认成功后页面仍会显示上一次自动归因的失败提示。设计 §8 的意图是「无当前假设时显示最近一次 run 的失败原因」；当前实现会在有当前假设时也显示。属于 UI 提示语义问题，不是数据或状态机缺陷，未在本任务修改。

> 其余主链路（自动归因、确认、拒绝、重跑、LLM 未配置、手动归因、reopened 重归因、playbook 开关）均按预期工作，未发现阻塞级或数据一致性缺陷。

## 结论

- `case.transition new → triaged` 自动投递 `case-attribution`；消费者产出 `proposed/agent` 提案并写 `attribution` 时间线事件，case 保持 `triaged`。confirm 后进入 `attributed` 并设置 `currentAttributionId`。
- `triaged` 上拒绝提案不改变状态，理由写入时间线；`attribution.run` 重跑产生新提案。`attribution.run` 对非 triaged case 返回 `400 invalid_params`。
- `purpose=attribution` 未配置时 run `failed` + `llm_not_configured`，状态不动、无空提案。
- 手动 `case.submitAttribution` → `case.confirmAttribution` 链路可用，`proposedBy: "human"` 与 Agent 提案走同一确认语义。
- `reopened → triaged` 清空 `currentAttributionId` 并自动重归因；旧确认归因保留为历史，`recurrenceCount` 正常递增。
- `playbook.update` 可关闭证据步骤且新 run 不再产出该步骤证据；禁用 `llm_hypothesis` 被 400 拒绝。
- 动作注册表为 44 个；`confirm` / `reject` 的 trustDefault 仍为 `confirm`。
- 浏览器级组件渲染未验证（见文首说明）；其余链路均经运行中的 worker 实测。
