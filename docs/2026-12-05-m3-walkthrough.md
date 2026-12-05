# M3 本地端到端走查记录（2026-12-05）

环境：本机 `wrangler dev`（Miniflare 本地 D1 / KV / Queue）、`pnpm --filter web build` 产物、本地搜索 stub `http://127.0.0.1:8899/search`（返回 `{"data":[...]}`）。Web 表单提交与 API 走查使用同一个 `case.create` 动作。

> 走查中 token 明文只在创建响应中出现一次；本记录只保留前缀。演示数据与本地 `.dev.vars` / `.wrangler` 状态均未提交。
>
> 本次执行环境没有可用的桌面浏览器，因此 `/report` 与 `/admin/trust` 页面按其调用的同一组动作（`case.create` / `trust.list` / `trust.set`）走查；前端构建与页面代码由 `pnpm --filter web build` 覆盖。

## 1. Bootstrap 与连接器

```text
POST /api/auth/register  {"email":"admin@caseloop.test", ...}
{"ok":true}
GET /api/auth/me
{"user":{"name":"Walkthrough Admin"},"tenant":{"name":"Walkthrough Admin 的团队"},"role":"tenant_admin"}
```

```text
POST /api/actions/connector.create  (Generic REST → http://127.0.0.1:8899/search)
{"id":"9184feec-…","name":"Local Stub Search","authConfig":{"type":"none","value":"••••"}, ...}
POST /api/actions/connector.test  {"id":"9184feec-…","query":"running shoe"}
{"ok":true,"itemCount":4,"sample":[{"item_id":"sku-1",...}, ...]}
```

## 2. Web 上报入口（/report 表单对应的动作）

```text
POST /api/actions/case.create
{"query":"跑步鞋 防滑","description":"web form walkthrough report","severity":"high","source":"manual"}
→ {"id":"fef27876-…","query":"跑步鞋 防滑","source":"manual","status":"new","severity":"high"}

POST /api/actions/case.get  {"id":"fef27876-…"}   （约 1 秒后）
events:
  - kind:"snapshot", payload:{trigger:"enrichment", connectorId:"9184feec-…", snapshotId:"bf89ffa2-…"}
  - kind:"evidence", payload:{type:"enrichment", snapshotId:"bf89ffa2-…", itemCount:4}
```

补全事件在创建后异步出现，详情页时间线据此渲染「补全完成」与快照入口。

## 3. Webhook 上报（Bearer）

```text
POST /api/webhooks/report
authorization: Bearer cl_00e8b3c…
{"query":"webhook 蓝牙耳机","description":"webhook walkthrough report","severity":"critical"}
→ HTTP 201 {"caseId":"c8c7c1fc-…"}

POST /api/actions/case.get  {"id":"c8c7c1fc-…"}
→ {"source":"webhook","severity":"critical", events:[snapshot(trigger:"enrichment"), evidence(type:"enrichment", itemCount:4)]}
```

## 4. Token scopes 与 trust 策略

创建两个 token：

```text
token.create {"name":"walkthrough-full"}                       → scopes 回读 ["*"]
token.create {"name":"walkthrough-case-scoped","scopes":["case.*"]} → scopes 回读 ["case.*"]
```

使用 `case.*` scoped token：

```text
POST /api/actions/case.transition        {"id":"c8c7c1fc-…","to":"triaged"}   → HTTP 200
POST /api/actions/case.submitAttribution {"caseId":"c8c7c1fc-…","category":"排序", ...} → HTTP 200
POST /api/actions/case.confirmAttribution {...}
→ HTTP 403 {"error":"trust_requires_human"}          # 默认 confirm，机器 token 不能代人确认

POST /api/actions/connector.create {...}
→ HTTP 403 {"error":"token_scope_denied"}            # scopes ["case.*"] 不含 connector.*
```

管理员 session 翻转信任策略后，同一 scoped token 重试成功：

```text
POST /api/actions/trust.set  {"action":"case.confirmAttribution","trust":"auto"} → HTTP 200
POST /api/actions/trust.list {} → {"action":"case.confirmAttribution","trustDefault":"confirm","trust":"auto","overridden":true}
POST /api/actions/case.confirmAttribution {...} → HTTP 200, status:"attributed"

POST /api/actions/trust.set  {"action":"case.confirmAttribution","trust":"confirm"} → HTTP 200  # /admin/trust 页面切回
POST /api/actions/trust.list {} → {"trustDefault":"confirm","trust":"confirm","overridden":true}
```

`/admin/trust` 页面的下拉切换调用同一组 `trust.list` / `trust.set` 动作；本次环境未接入桌面浏览器，页面逻辑由构建与上述动作调用覆盖。

## 5. 动作注册表

```text
GET /api/actions/meta → 24 actions（M2 的 22 个 + trust.list + trust.set）
```

## 结论

- 被动上报两条入口（Web 表单 / webhook）都经 `case.create` 落库，`source` 分别为 `manual` / `webhook`。
- `case.create` 后的队列补全在本地 `wrangler dev` 中正常消费：快照 `trigger:"enrichment"` + `evidence {type:"enrichment"}` 事件出现。
- 默认 confirm 动作对 token actor 返回 `403 trust_requires_human`；租户覆盖为 auto 后同一 token 成功。
- `scopes:["case.*"]` 的 token 可调用 case 动作、不可调用 connector 动作（`403 token_scope_denied`）。
- 无生产代码缺陷暴露；本次走查未发现需要修复的 bug。
