# A2.1 走查记录：case variant tags

日期：2026-12-09。分支/worktree：`a2.1-runtime-alignment`。范围见 [设计](superpowers/specs/2026-12-09-case-variant-tags-design.md) 与 [计划](superpowers/plans/2026-12-09-case-variant-tags.md) Task 7。

本记录只覆盖真实 Node 22 + SQLite 的 HTTP/CLI 邻近冒烟：迁移、`case.create` 去重、`case.list` variant 过滤、`case.statsByVariant`、`/api` 与 `/v1` 一致性、以及 bearer token webhook 上报。**不包含 Docker 构建或浏览器 UI 验证**；本机没有执行这两类检查。

## 环境

- macOS（darwin），Node `v22.22.3`，pnpm `10.30.3`，sqlite3 `3.51.0`，jq `1.8.1`。
- 临时目录由 `mktemp -d` 创建：`/var/folders/ns/jwtkglbn4mg6mljwm9tq9k0h0000gn/T//caseloop-variant-smoke.Dc1pJ2`。数据库、静态目录、server 日志都在其中，未进入仓库。
- 端口 `3110`；`COOKIE_SECURE=false`；`CREDENTIAL_KEY` 为一次性 64 字符 hex 值。
- 本文中 token 一律写成 `cl_<redacted>`；真实 token 只保存在冒烟 shell 变量里。

## 1. 构建与启动

```bash
pnpm --filter @caseloop/server build
```

```text
> @caseloop/server@0.1.0 build .../packages/server
> esbuild src/index.ts --bundle --platform=node --format=esm --target=node22 --outfile=dist/index.js --external:better-sqlite3

  dist/index.js  1.3mb ⚠️

⚡ Done in 75ms
```

```bash
TMP=$(mktemp -d)
mkdir -p "$TMP/static"
printf '<!doctype html>variant walkthrough' > "$TMP/static/index.html"

STATIC_DIR="$TMP/static" \
MIGRATIONS_DIR="$PWD/packages/core/drizzle" \
DATABASE_PATH="$TMP/caseloop.db" \
CREDENTIAL_KEY="$(node -e 'process.stdout.write("ab".repeat(32))')" \
COOKIE_SECURE=false PORT=3110 \
node packages/server/dist/index.js >"$TMP/server.log" 2>&1 &
SERVER_PID=$!

# 轮询直到健康检查成功
curl -fsS http://127.0.0.1:3110/api/health
```

```text
CaseLoop server listening on http://127.0.0.1:3110
{"ok":true}
```

## 2. 迁移 0007

server 启动时按 `MIGRATIONS_DIR` 应用迁移。`0007_aberrant_scream.sql` 的内容：

```sql
ALTER TABLE `cases` ADD `variant_id` text;--> statement-breakpoint
ALTER TABLE `cases` ADD `variant_key` text;--> statement-breakpoint
CREATE INDEX `cases_tenant_variant_idx` ON `cases` (`tenant_id`,`variant_id`);--> statement-breakpoint
CREATE INDEX `cases_tenant_variant_key_idx` ON `cases` (`tenant_id`,`variant_key`);
```

实际数据库校验：

```bash
sqlite3 "$TMP/caseloop.db" \
  "pragma table_info(cases);" | awk -F'|' '{print $2}' | tr '\n' ' '
```

```text
id tenant_id query title description source status severity assignee_id current_attribution_id recurrence_count created_at updated_at variant_id variant_key
```

```bash
sqlite3 "$TMP/caseloop.db" "pragma index_list(cases);"
```

```text
0|cases_tenant_variant_key_idx|0|c|0
1|cases_tenant_variant_idx|0|c|0
2|cases_tenant_query_idx|0|c|0
3|cases_tenant_status_idx|0|c|0
4|sqlite_autoindex_cases_1|1|pk|0
```

```bash
sqlite3 "$TMP/caseloop.db" \
  "select id, hash, created_at from __drizzle_migrations order by created_at;"
```

输出共 8 行（0000–0007）；最后一行对应 0007：

```text
6944c8feb695c166f948ccbe0b22b227b7c4efff69daa846a5e4590a41d40d33|1796798505232
```

## 3. 注册第一个 admin 与 webhook token

```bash
B=http://127.0.0.1:3110

curl -c "$TMP/cookies" -X POST "$B/api/auth/register" \
  -H 'content-type: application/json' \
  -d '{"name":"Variant Smoke","email":"variant@example.com","password":"12345678"}'
```

```json
{"ok":true}
```

```bash
curl -b "$TMP/cookies" -X POST "$B/v1/actions/token.create" \
  -H 'content-type: application/json' \
  -d '{"name":"variant-webhook","scopes":["case.*"]}'
```

```json
{
  "id": "f7f8087a-f7f0-4ea2-9d38-a2edeb9790c0",
  "name": "variant-webhook",
  "prefix": "cl_<redacted>",
  "token": "cl_<redacted>"
}
```

## 4. create 与 dedupe

```bash
CASE_ID=$(curl -sS -b "$TMP/cookies" -X POST "$B/v1/actions/case.create" \
  -H 'content-type: application/json' \
  -d '{"query":"蓝牙耳机 延迟","variantId":"exp-1:A","variantKey":"A"}' \
  | jq -r '.id')
```

第一个 case 的 id：`09189849-2ffc-43d3-b7a5-818eef77e96c`。以下 create 输出为关键字段节选（`createdAt`/`updatedAt` 等未列出的字段保持原值）：

```json
{
  "id": "09189849-2ffc-43d3-b7a5-818eef77e96c",
  "query": "蓝牙耳机 延迟",
  "source": "manual",
  "status": "new",
  "severity": "medium",
  "variantId": "exp-1:A",
  "variantKey": "A"
}
```

同一 query 以 variant B 再次 create：

```bash
curl -sS -b "$TMP/cookies" -X POST "$B/v1/actions/case.create" \
  -H 'content-type: application/json' \
  -d '{"query":"蓝牙耳机 延迟","variantId":"exp-1:B","variantKey":"B"}'
```

```json
{
  "id": "09189849-2ffc-43d3-b7a5-818eef77e96c",
  "query": "蓝牙耳机 延迟",
  "source": "manual",
  "status": "new",
  "severity": "medium",
  "variantId": "exp-1:A",
  "variantKey": "A",
  "deduped": true
}
```

返回同一个 `id` 且 `deduped: true`；case 仍保留创建时的 `exp-1:A`。

创建一个独立的 `exp-2:B` case，供 key-only 查询使用：

```bash
curl -sS -b "$TMP/cookies" -X POST "$B/v1/actions/case.create" \
  -H 'content-type: application/json' \
  -d '{"query":"蓝牙耳机 音质","variantId":"exp-2:B","variantKey":"B"}'
```

```json
{
  "id": "c4ba64de-38ad-4161-994e-a7082aea7d4b",
  "query": "蓝牙耳机 音质",
  "source": "manual",
  "status": "new",
  "severity": "medium",
  "variantId": "exp-2:B",
  "variantKey": "B"
}
```

去重后的时间线（`case.get`）：

```bash
curl -sS -b "$TMP/cookies" -X POST "$B/v1/actions/case.get" \
  -H 'content-type: application/json' -d "{\"id\":\"$CASE_ID\"}" \
  | jq '{id, query, variantId, variantKey, events: [.events[] | {kind, actorType, payload}]}'
```

```json
{
  "id": "09189849-2ffc-43d3-b7a5-818eef77e96c",
  "query": "蓝牙耳机 延迟",
  "variantId": "exp-1:A",
  "variantKey": "A",
  "events": [
    {
      "kind": "evidence",
      "actorType": "system",
      "payload": {
        "type": "enrichment_failed",
        "code": "no_connector",
        "message": "No search connector is configured"
      }
    },
    {
      "kind": "evidence",
      "actorType": "user",
      "payload": {
        "deduped": true,
        "query": "蓝牙耳机 延迟",
        "variantId": "exp-1:B",
        "variantKey": "B"
      }
    }
  ]
}
```

去重命中没有改写 case 的 variant，而是把后来的 `exp-1:B` 记入 evidence；`enrichment_failed/no_connector` 是因为本次冒烟没有配置搜索连接器，属于预期。

## 5. case.list：按 variantId 与 variantKey

```bash
curl -sS -b "$TMP/cookies" -X POST "$B/v1/actions/case.list" \
  -H 'content-type: application/json' -d '{"variantId":"exp-1:A"}' \
  | jq '[.rows[] | {id, query, variantId, variantKey}]'
```

```json
[
  {
    "id": "09189849-2ffc-43d3-b7a5-818eef77e96c",
    "query": "蓝牙耳机 延迟",
    "variantId": "exp-1:A",
    "variantKey": "A"
  }
]
```

key-only 查询（下图为 §8 webhook 创建 `exp-3:B` 之后再查一次的结果；webhook 之前只返回 `exp-2:B`）：

```bash
curl -sS -b "$TMP/cookies" -X POST "$B/v1/actions/case.list" \
  -H 'content-type: application/json' -d '{"variantKey":"B"}' \
  | jq '[.rows[] | {id, query, variantId, variantKey}]'
```

```json
[
  {
    "id": "c4ba64de-38ad-4161-994e-a7082aea7d4b",
    "query": "蓝牙耳机 音质",
    "variantId": "exp-2:B",
    "variantKey": "B"
  },
  {
    "id": "4ea6d119-2eb5-4586-9643-c559c823b832",
    "query": "蓝牙耳机 通话",
    "variantId": "exp-3:B",
    "variantKey": "B"
  }
]
```

webhook 之前同一 key-only 查询只返回 `exp-2:B`；被去重的 `exp-1:A` 不会因为 dedupe evidence 里出现过 `exp-1:B` 而出现在 key=`B` 的结果里。key-only 是跨实验查询：`exp-2:B` 和 `exp-3:B` 都返回。

## 6. case.statsByVariant

本节为 webhook 之前的统计。为便于阅读，`openOnly`、`statuses`、`variantIds` 的输出用 `jq` 只保留关键字段；数值与完整 JSON 一致。

### `{}`（webhook 之前）

```bash
curl -sS -b "$TMP/cookies" -X POST "$B/v1/actions/case.statsByVariant" \
  -H 'content-type: application/json' -d '{}' | jq .
```

```json
{
  "variants": [
    {
      "variantId": "exp-1:A",
      "variantKey": "A",
      "total": 1,
      "byStatus": {
        "new": 1,
        "triaged": 0,
        "attributed": 0,
        "fixing": 0,
        "pending_regression": 0,
        "closed": 0,
        "reopened": 0
      },
      "bySeverity": {
        "low": 0,
        "medium": 1,
        "high": 0,
        "critical": 0
      }
    },
    {
      "variantId": "exp-2:B",
      "variantKey": "B",
      "total": 1,
      "byStatus": {
        "new": 1,
        "triaged": 0,
        "attributed": 0,
        "fixing": 0,
        "pending_regression": 0,
        "closed": 0,
        "reopened": 0
      },
      "bySeverity": {
        "low": 0,
        "medium": 1,
        "high": 0,
        "critical": 0
      }
    }
  ],
  "untagged": {
    "total": 0,
    "byStatus": {
      "new": 0,
      "triaged": 0,
      "attributed": 0,
      "fixing": 0,
      "pending_regression": 0,
      "closed": 0,
      "reopened": 0
    },
    "bySeverity": {
      "low": 0,
      "medium": 0,
      "high": 0,
      "critical": 0
    }
  }
}
```

`exp-1:A` 和 `exp-2:B` 各 `total: 1`，`untagged.total: 0`。被去重的 `exp-1:B` 没有独立 case row，因此 **不出现在 `variants` 中**（零计数 variant 不返回）。

### `{"openOnly":true}`

```bash
curl -sS -b "$TMP/cookies" -X POST "$B/v1/actions/case.statsByVariant" \
  -H 'content-type: application/json' -d '{"openOnly":true}' \
  | jq '{variants: [.variants[] | {variantId, total}], untaggedTotal: .untagged.total}'
```

```json
{
  "variants": [
    { "variantId": "exp-1:A", "total": 1 },
    { "variantId": "exp-2:B", "total": 1 }
  ],
  "untaggedTotal": 0
}
```

### `{"statuses":["closed"]}`

```bash
curl -sS -b "$TMP/cookies" -X POST "$B/v1/actions/case.statsByVariant" \
  -H 'content-type: application/json' -d '{"statuses":["closed"]}' \
  | jq '{variants: [.variants[] | {variantId, total}], untaggedTotal: .untagged.total}'
```

```json
{
  "variants": [],
  "untaggedTotal": 0
}
```

所有 case 都是 `new`，所以 closed 过滤为空；这也说明过滤发生在聚合之前，不会返回计数为 0 的 variant。

## 7. `/api` 与 `/v1` 一致性

冒烟时两条 stats 请求分别用 `tee "$TMP/stats-v1.json" | jq .` 和 `tee "$TMP/stats-api.json" | jq .` 保存并展示完整 JSON（内容同 §6）；随后比较两个文件：

```bash
cmp -s "$TMP/stats-v1.json" "$TMP/stats-api.json" && echo "identical (cmp exit 0)"
```

```text
identical (cmp exit 0)
```

`/api/actions/case.statsByVariant` 与 `/v1/actions/case.statsByVariant` 返回字节一致的 JSON。

## 8. Webhook 上报

使用 §3 创建的 `case.*` token（真实值保存在 shell 变量里）：

```bash
curl -sS -o "$TMP/webhook-body.json" -w 'HTTP %{http_code}\n' \
  -X POST "$B/api/webhooks/report" \
  -H "authorization: Bearer cl_<redacted>" \
  -H 'content-type: application/json' \
  -d '{"query":"蓝牙耳机 通话","variantId":"exp-3:B","variantKey":"B"}'
jq . "$TMP/webhook-body.json"
```

```text
HTTP 201
{
  "caseId": "4ea6d119-2eb5-4586-9643-c559c823b832"
}
```

```bash
curl -sS -b "$TMP/cookies" -X POST "$B/v1/actions/case.get" \
  -H 'content-type: application/json' \
  -d '{"id":"4ea6d119-2eb5-4586-9643-c559c823b832"}' \
  | jq '{id, source, variantId, variantKey, status, severity, query}'
```

```json
{
  "id": "4ea6d119-2eb5-4586-9643-c559c823b832",
  "source": "webhook",
  "variantId": "exp-3:B",
  "variantKey": "B",
  "status": "new",
  "severity": "medium",
  "query": "蓝牙耳机 通话"
}
```

webhook 创建的 case 为 `source=webhook`、`variantId=exp-3:B`。随后 `statsByVariant {}` 增加第三行（节选关键字段）：

```bash
curl -sS -b "$TMP/cookies" -X POST "$B/v1/actions/case.statsByVariant" \
  -H 'content-type: application/json' -d '{}' \
  | jq '{variants: [.variants[] | {variantId, variantKey, total, byStatus}], untaggedTotal: .untagged.total}'
```

```json
{
  "variants": [
    { "variantId": "exp-1:A", "variantKey": "A", "total": 1, "byStatus": { "new": 1, "triaged": 0, "attributed": 0, "fixing": 0, "pending_regression": 0, "closed": 0, "reopened": 0 } },
    { "variantId": "exp-2:B", "variantKey": "B", "total": 1, "byStatus": { "new": 1, "triaged": 0, "attributed": 0, "fixing": 0, "pending_regression": 0, "closed": 0, "reopened": 0 } },
    { "variantId": "exp-3:B", "variantKey": "B", "total": 1, "byStatus": { "new": 1, "triaged": 0, "attributed": 0, "fixing": 0, "pending_regression": 0, "closed": 0, "reopened": 0 } }
  ],
  "untaggedTotal": 0
}
```

`variantIds` 过滤（含 `variantIds` 时不计算 untagged）：

```bash
curl -sS -b "$TMP/cookies" -X POST "$B/v1/actions/case.statsByVariant" \
  -H 'content-type: application/json' \
  -d '{"variantIds":["exp-1:A","exp-3:B"]}' \
  | jq '{variants: [.variants[] | {variantId, total}], untagged: .untagged.total}'
```

```json
{
  "variants": [
    { "variantId": "exp-1:A", "total": 1 },
    { "variantId": "exp-3:B", "total": 1 }
  ],
  "untagged": 0
}
```

## 9. 清理

```bash
kill "$SERVER_PID"
wait "$SERVER_PID" 2>/dev/null
rm -rf "$TMP"
```

清理后确认 `3110` 无监听、临时目录不存在；server 日志、SQLite 文件、cookies 与真实 token 均未进入仓库。

## 10. 全量验证

在仓库根目录执行：

| 命令 | 结果 |
| --- | --- |
| `pnpm -r test` | exit 0；75 个测试文件 / 524 个测试全部通过 |
| `pnpm --filter @caseloop/core exec tsc --noEmit` | exit 0 |
| `pnpm --filter worker exec tsc --noEmit` | exit 0 |
| `pnpm --filter @caseloop/server exec tsc --noEmit` | exit 0 |
| `pnpm --filter @caseloop/api-client build` | exit 0 |
| `pnpm --filter @caseloop/cli build` | exit 0，`dist/index.js` 可执行 |
| `pnpm --filter @caseloop/mcp build` | exit 0 |
| `pnpm --filter web build` | exit 0，生成 `dist/` |
| `pnpm --filter @caseloop/core check:boundary` | `boundary check passed` |
| `pnpm check:client-boundary` | `client boundary check passed` |

测试包明细：

```text
api-client   2 files /   6 tests passed
web          5 files /  14 tests passed
core         9 files /  19 tests passed
cli          3 files /  24 tests passed
mcp          3 files /  11 tests passed
server       9 files /  38 tests passed
worker      44 files / 412 tests passed
```

worker 套件仍会打印既有的 `@cloudflare/vitest-pool-workers` 警告和 teardown 噪声：

```text
uncaught exception; source = Uncaught (in promise);
EnvironmentTeardownError: [vitest-worker]: Closing rpc while "resolve" was pending
```

该噪声不影响结果；`pnpm -r test` 退出码为 0，`Test Files 44 passed`、`Tests 412 passed`。属于既有的测试环境 teardown 行为，不是本次变更引入的失败。

## 11. 结论与已知事项

- 迁移 `0007` 在真实 SQLite 上成功添加 `variant_id` / `variant_key` 及两个索引。
- `case.create` 去重返回原 case 与 `deduped: true`，保留创建时 variant，并把后来的 variant 写入 evidence。
- `case.list` 的 `variantId` / `variantKey` 过滤符合预期；key-only 查询跨实验返回 `exp-2:B` 与 `exp-3:B`。
- `case.statsByVariant` 的 `{}`、`openOnly`、`statuses`、`variantIds` 行为符合设计；零计数 variant 不出现；`untagged` 在未传 `variantIds` 时统计无 tag case。
- `/api` 与 `/v1` 的 stats 输出字节一致。
- webhook bearer token 上报返回 201，case 记录 `source=webhook` 与 `variantId=exp-3:B`。
- 本记录不覆盖 Docker build/run 和浏览器 DOM/截图；这两项由 CI 与后续人工验收覆盖。
