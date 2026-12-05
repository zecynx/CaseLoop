# M3 本地端到端走查记录（2026-12-05）

环境：本机 `wrangler dev`（Miniflare 本地 D1 / KV / Queue）、`pnpm --filter web build` 产物、本地搜索 stub `http://127.0.0.1:8899/search`（返回 `{"data":[...]}`）。Web 表单提交与 API 走查使用同一个 `case.create` 动作。

> 走查中 token 明文只在创建响应中出现一次；本记录只保留前缀。演示数据与本地 `.dev.vars` / `.wrangler` 状态均未提交。
>
> 本次执行环境没有可用的桌面浏览器，未进行浏览器内的组件渲染/点击验证。替代证据：在运行中的 `wrangler dev` 与 `pnpm --filter web dev` 上直接探测 `/report`、`/admin/trust` 路由（均返回 200），并调用两个页面实际使用的同一组 `apiAction`（`case.create` / `trust.list` / `trust.set`）验证页面背后的动作链路。`pnpm --filter web build` 只证明可构建，不执行页面逻辑；浏览器级渲染仍是本记录未覆盖的残余 gap。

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

补全事件在创建后异步出现；详情页时间线按事件 `kind` 渲染「证据」/「快照」标签，快照表的触发方式列把 `trigger: "enrichment"` 显示为「补充」。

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
POST /api/actions/trust.list {} → {"rows":[…24 行…]}   # 行级摘录：
  {"action":"case.confirmAttribution","trustDefault":"confirm","trust":"auto","overridden":true}
POST /api/actions/case.confirmAttribution {...} → HTTP 200, status:"attributed"

POST /api/actions/trust.set  {"action":"case.confirmAttribution","trust":"confirm"} → HTTP 200  # /admin/trust 页面切回
POST /api/actions/trust.list {} → {"rows":[…24 行…]}   # 行级摘录：
  {"action":"case.confirmAttribution","trustDefault":"confirm","trust":"confirm","overridden":true}
```

`/admin/trust` 页面的下拉切换调用同一组 `trust.list` / `trust.set` 动作；本次环境未接入桌面浏览器，上述调用覆盖的是页面背后的动作链路，浏览器级渲染未验证。

## 5. 页面路由与页面动作探测（本次补测）

`/report` 与 `/admin/trust` 在两种方式下都返回 200：worker 的已构建静态资源（`wrangler dev` 的 `ASSETS` binding + SPA fallback）与 `pnpm --filter web dev` 的 Vite dev server（本机 5173–5175 被占用，实际端口 5176）。

```text
# worker（已构建产物，SPA fallback）
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://127.0.0.1:8787/report
200 text/html; charset=utf-8
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://127.0.0.1:8787/admin/trust
200 text/html; charset=utf-8

# Vite dev server（pnpm --filter web dev）
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://localhost:5176/report
200 text/html
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://localhost:5176/admin/trust
200 text/html
```

页面逻辑对照（页面源码里的 `apiAction` 与本次实测调用）：

| 页面 | 页面源码调用 | 实测动作 |
| --- | --- | --- |
| `/report` | `case.create`（`source:"manual"`，成功后跳转详情） | `case.create` → HTTP 200 返回 case；约 2s 后 `case.get` 出现 `snapshot(trigger:"enrichment")` + `evidence(type:"enrichment")` |
| `/admin/trust` | `trust.list` 加载列表；下拉切换调用 `trust.set`，成功后重新 `trust.list` | `trust.list` → `{"rows":[…24 行…]}`；`trust.set case.confirmAttribution=auto` → 200；行变为 `trust:"auto", overridden:true`；`trust.set …=confirm` → 200 |

残余 gap：本环境没有桌面/应用内浏览器，因此没有验证组件在真实浏览器中的渲染与点击交互（如下拉框 DOM 状态）。以上证据覆盖路由可达与页面动作链路的服务端行为，不覆盖浏览器级组件渲染；`pnpm --filter web build` 通过只说明可构建。

## 6. 动作注册表

```text
GET /api/actions/meta → 24 actions（M2 的 22 个 + trust.list + trust.set）
```

## 结论

- 被动上报两条入口（Web 表单 / webhook）都经 `case.create` 落库，`source` 分别为 `manual` / `webhook`。
- `case.create` 后的队列补全在本地 `wrangler dev` 中正常消费：快照 `trigger:"enrichment"` + `evidence {type:"enrichment"}` 事件出现。
- 默认 confirm 动作对 token actor 返回 `403 trust_requires_human`；租户覆盖为 auto 后同一 token 成功。
- `scopes:["case.*"]` 的 token 可调用 case 动作、不可调用 connector 动作（`403 token_scope_denied`）。
- `/report` 与 `/admin/trust` 路由可达（worker 构建产物与 Vite dev server 均为 200），页面背后的 `case.create` / `trust.list` / `trust.set` 动作已实测；浏览器级组件渲染未验证。
- 无生产代码缺陷暴露；本次走查未发现需要修复的 bug。
