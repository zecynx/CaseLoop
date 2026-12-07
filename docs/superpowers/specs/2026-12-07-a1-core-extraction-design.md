# A1：Core 抽取与 Worker 适配设计

日期：2026-12-07。状态：已批准（用户批准 A1 执行）。范围：M6 前置的架构切片，不是完整方案 A。

## 意图与为什么

CaseLoop 目前只有 `packages/worker`，D1 / KV / Queues / AI / ASSETS / Cron 与领域代码混在一起。M6 会新增 `case-regression` 队列、回归消费者、QJ 轮询（依赖 Queue `delaySeconds`）、2 张表和 5 个 action；这些恰好是最依赖运行时的部分。若先做 M6 再抽 core，等于把最新、最复杂的代码再搬一次。

A1 的目标是**先建立平台无关的领域层和运行时端口**，让 M6 直接落在最终结构上。A1 不改变任何产品行为，不新增功能，不迁移 Node server，不做 demo/Landing/UI/Postgres。

## 目标

1. 新建 `packages/core`，承载 schema、domain、actions、consumers、cron、connector、credentials、auth primitives。
2. 定义运行时端口：`Database`、`SessionStore`、`PasswordHasher`、`JobQueue`、`ActionServices`。
3. `packages/worker` 变为 Cloudflare 适配层：D1 / KV / Queues / AI / ASSETS / Cron，以及 Hono routes/middleware。
4. 现有 33 个 worker 测试**不改测试文件、全部保持绿色**（通过兼容 shim/wrapper）。
5. 新增一个 Node + better-sqlite3 的 core smoke test，证明 core 能脱离 Worker 运行。
6. 迁移目录迁到 `packages/core/drizzle`，worker 的 wrangler/vitest 指向新路径。

## 非目标

- 不迁 Hono routes / middleware 到 core（A2）。
- 不新增 `packages/server`（A2）。
- 不迁 Postgres（A5）。
- 不做 demo、Landing、产品页重构（A3/A4）。
- 不实施 M6 的回归/QJ 功能。
- 不清理兼容 shim（A2 清理）。

## 目标结构

```
packages/core
  src/
    actions/            # 真实 action 实现 + dispatch/registry/types
    attribution/        # 归因消费者
    audit/              # 审计写入
    auth/               # bootstrap/session/token（密码哈希只留接口）
    connector/          # REST 连接器 + presets
    cron/               # 快照保留 + 巡检 dispatcher
    crypto/             # 凭据 AES-GCM
    db/                 # schema + Database port + SQLite 错误匹配
    domain/             # case machine / capture / LLM / rules / playbook / trust
    enrich/             # 补全消费者
    patrol/             # 巡检消费者
    queues.ts           # 队列消息类型
    runtime/services.ts # SessionStore / PasswordHasher / JobQueue / ActionServices
    index.ts
  drizzle/              # 迁移（从 worker 迁入）
  test/                 # Node + better-sqlite3 smoke

packages/worker
  src/
    adapters/cloudflare/ # passwords + services（Env -> ActionServices）
    db/client.ts         # D1 Drizzle + DatabaseOperations
    actions/*            # 兼容 facade/wrapper/shim（A2 删除）
    domain/*             # 兼容 shim（A2 删除）
    ...routes/middleware/index/env/validation 保持
```

## 运行时端口

```ts
export interface SessionStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(hash: string, password: string): Promise<boolean>;
}

export interface JobQueue<T> {
  send(body: T, options?: { delaySeconds?: number }): Promise<unknown>;
  sendBatch?(messages: { body: T; delaySeconds?: number }[]): Promise<unknown>;
}

export interface ActionServices {
  credentialKey?: string;
  enrichQueue?: JobQueue<EnrichQueueMessage>;
  patrolQueue?: JobQueue<PatrolQueueMessage>;
  attributionQueue?: JobQueue<AttributionQueueMessage>;
  ai?: LlmAiBinding;
}
```

`Database` 采用 QueryJudge 已验证的端口：

```ts
export type Database = QueryDb & {
  unitOfWork(
    build: (tx: DrizzleDb) => readonly DatabaseBatch[],
  ): Promise<UnitOfWorkResult[]>;
  runSql(query: SQLWrapper): Promise<{ changes: number }>;
  allSql<T = unknown>(query: SQLWrapper): Promise<T[]>;
};
```

## 关键决定

1. **不改现有测试**：A1 在 worker 保留兼容 shim/wrapper，测试继续 import 原路径。A2 再删。
2. **core 不依赖 worker / Cloudflare / Hono**：core 只用 Drizzle、zod、WebCrypto、fetch。`argon2-wasm-edge` 的 WASM import 留在 worker 适配器。
3. **密码哈希走端口**：`bootstrapTenant`、`member.invite`、`member.resetPassword` 接受 `PasswordHasher`，不再直接 import argon2。
4. **KV 会话走端口**：core session 函数接受 `SessionStore`；Worker 的 `KVNamespace` 结构兼容。
5. **队列走端口**：`JobQueue` 从第一天就带 `delaySeconds`，供 M6 QJ 轮询使用。
6. **D1 batch 走 `unitOfWork`**：core 不再调用 `db.batch` / `db.run`；D1 adapter 内部实现 `db.batch` 与 `.meta.changes` 映射。
7. **认证 token helpers 与密码哈希分离**：`generateToken` / `hashApiToken` 是 WebCrypto，进 core；`hashPassword` / `verifyPassword` 留在 worker adapter。
8. **兼容层显式标记**：所有 shim/wrapper 文件顶部注释 `A1 compatibility shim; remove in A2`，避免被误认为最终结构。

## 验收

- `pnpm --filter @caseloop/core test`：Node + better-sqlite3 smoke 通过（迁移、写入、读取、dispatch `case.create`）。
- `pnpm --filter worker test`：33 个现有测试全绿，测试文件零修改。
- `pnpm --filter @caseloop/core exec tsc --noEmit`、`pnpm --filter worker exec tsc --noEmit` 干净。
- `pnpm --filter web build` 通过。
- `pnpm --filter worker exec wrangler deploy --dry-run` 通过。
- `wrangler.toml` 的 `migrations_dir` 指向 `../core/drizzle`，本地/远程迁移行为不变。

## 风险

1. **批量写入语义**：`db.batch` -> `unitOfWork` 必须保持原子性与 `changes` 计数。用现有 case/attribution/member 测试兜底。
2. **原始 SQL changes**：`db.run(...).meta.changes` -> `runSql(...).changes`。用 token 上限、成员禁用、case 去重测试兜底。
3. **密码哈希**：Argon2 WASM 只允许在 worker adapter；core 测试用 fake hasher，不验证真实哈希。
4. **兼容层复杂度**：shim 多但都无逻辑；A2 删除。若某 shim 出现业务逻辑，视为设计错误。
5. **类型漂移**：core `Database` 与 D1 `DrizzleD1Database` 的差异集中在 `db/client.ts` 一处 cast，其他代码只用端口类型。
