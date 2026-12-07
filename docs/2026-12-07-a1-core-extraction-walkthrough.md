# A1 Core 抽取走查记录

日期：2026-12-07。分支：`a1-core-extraction`（worktree）。基线：`b1d0f96`（main，M5 完成）。范围见 [设计](superpowers/specs/2026-12-07-a1-core-extraction-design.md) 与 [计划](superpowers/plans/2026-12-07-a1-core-extraction.md)。

## 结果

A1 完成：`packages/core` 承载平台无关的 schema、domain、44 个 action、auth 原语、connectors、队列消费者与 cron 业务逻辑；`packages/worker` 只保留 Cloudflare 适配层（D1/KV/Queues/AI/ASSETS、Argon2、Hono 路由、队列/scheduled 入口）和 A1 兼容 shim。

现有 33 个 worker 测试文件**零修改**，全部通过。迁移目录仅有 `packages/core/drizzle`，内容与 A1 前逐字节一致。

## 提交

```
4e93ac3 docs: a1 core extraction design and plan
6d102ed refactor: scaffold core package with database port
0f740fe refactor: add runtime ports and auth adapters
8cd2ca6 refactor: move domain and connector logic into core
da70a41 refactor: move actions and dispatch into core
04b5cdb refactor: move queue consumers and cron into core
```

Task 6（worker 接线）无需改代码：Task 4/5 已经把入口、路由、env 与 scheduled handler 接到最终形态。Task 7 增加 Node/SQLite dispatch smoke 与文档。

## 最终验证

### 全量测试

```
$ pnpm -r test
packages/mcp test:    Test Files  3 passed (3)    Tests  10 passed (10)
packages/core test:   Test Files  3 passed (3)    Tests   9 passed (9)
packages/web test:    Test Files  3 passed (3)    Tests  11 passed (11)
packages/worker test: Test Files 33 passed (33)   Tests 309 passed (309)
```

### 类型检查

```
$ pnpm --filter @caseloop/core exec tsc --noEmit   # exit 0
$ pnpm --filter worker exec tsc --noEmit           # exit 0
```

### Web 构建

```
$ pnpm --filter web build
✓ built in 761ms
dist/assets/index-Bbeof5RW.css   38.43 kB │ gzip:  5.43 kB
dist/assets/index-ClkAuRNA.js   304.65 kB │ gzip: 96.00 kB
```

### Worker 打包

```
$ pnpm --filter worker exec wrangler deploy --dry-run
Total Upload: 1258.40 KiB / gzip: 229.84 KiB
Bindings: SESSIONS, CASE_ENRICH, CASE_PATROL, CASE_ATTRIBUTION, DB, AI, ASSETS
--dry-run: exiting now.
```

### Core 边界

```
$ rg -n 'cloudflare:|@cloudflare/|from "hono|from "\.\./.*worker|argon2-wasm-edge|KVNamespace|D1Database' packages/core/src
# 无匹配
```

## Node/SQLite smoke

`packages/core/test/smoke.test.ts` 用 better-sqlite3 + 真实迁移启动一个 `Database`，通过 core `dispatchAction` 执行 `case.create`：

- 返回 case `status = "new"`；
- `cases` 与 `audit_logs` 各一行；
- 向 fake `JobQueue` 投递一条 `{ caseId, tenantId }` 补全消息。

这证明领域层不依赖 Worker 运行时即可执行真实 action（含 zod 校验、权限、审计、队列端口）。

## 偏差与裁决

1. **`createDb` 返回 `Database & DrizzleDb`**：冻结的 `attribution-consumer.test.ts` 把 `createDb` 结果和 Proxy 标注为 `DrizzleDb`。为保持测试零修改，worker 适配器返回端口 + 原始 driver handle；core 只消费 `Database`。A2 删除兼容层时可收窄为 `Database`。
2. **D1 `meta.changes` → `.returning()`**：计划只列了 `db.run(...).meta.changes`，但 5 个 action 与快照清理还依赖 `(await update/delete).meta.changes`。改为 `.returning({ id })` + 长度判断，SQLite/Postgres 都支持。
3. **迁移删除落在 Task 2 提交**：Task 1 的暂存集只加入了 core 副本，worker 旧目录的删除随 Task 2 提交；最终树只有一份迁移且哈希一致。
4. **`ActionEnvironment` 保留大写字段接口**：设计文档曾提议 `type ActionEnvironment = ActionServices`，但未修改的测试用 `{ CREDENTIAL_KEY }` 构造它；因此 core 导出一个仅用于兼容的旧接口，业务代码不使用。
5. **better-sqlite3 12.x**：CI 仍是 Node 20；选择支持 Node 20 的 12.11.1，并在 `pnpm-workspace.yaml` 加 `onlyBuiltDependencies: [better-sqlite3]` 允许安装脚本。
6. **`db.run` → `db.runSql`**：`actions/token.ts`、`actions/case.ts`、`actions/member.ts` 的 4 处原始 SQL 全部改为端口方法，change 计数语义由现有测试覆盖。

## 兼容 shim 清单（A2 删除）

- `packages/worker/src/actions/{types,registry,case,connector,llm-provider,patrol,snapshot,trust,attribution,member,playbook,scopes,token}.ts`
- `packages/worker/src/actions/{dispatch,index}.ts`（旧签名 facade + 注册入口）
- `packages/worker/src/domain/{case-machine,snapshot-diff,patrol-rules,llm,playbook,trust,capture,attribution-steps}.ts`
- `packages/worker/src/connector/*`、`crypto/credentials.ts`、`audit/log.ts`
- `packages/worker/src/auth/{crypto,session,bootstrap}.ts`
- `packages/worker/src/{enrich,patrol,attribution}/consumer.ts`、`cron/{cleanup,patrol-dispatch}.ts`
- `packages/worker/src/db/{schema,errors}.ts`

所有文件顶部均有 `// A1 compatibility shim; remove in A2.` 或 `// A1 compatibility wrapper; remove in A2.`。

## 后续（不在 A1）

- A2：Node server + SQLite、Hono 路由迁移、删除兼容 shim；随后 M6 回归/QJ 集成。
- A5：Postgres overlay；`Database` 端口与 `DatabaseBatch` 已为此预留。
