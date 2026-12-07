# M6 走查记录：回归验证、复发检测与 QueryJudge 互通

日期：2026-12-07。分支：`m6-regression`（A1 合并后的 `main` 基线）。范围见 [M6 设计](superpowers/specs/2026-12-06-m6-regression-design.md) 与 [实施计划](superpowers/plans/2026-12-06-m6-regression.md)。

## 环境与限制

- `wrangler dev`（本地 D1/KV/队列/ASSETS）+ 一个 Node stub，同时提供搜索、OpenAI 兼容 LLM 与 QueryJudge 响应。
- 当前环境无外网，`AI` binding 在 `wrangler dev` 下会尝试 remote proxy，启动失败。走查使用**临时** `packages/worker/wrangler.walkthrough.toml`（从正式配置复制，移除 `[ai]`），并在结束后删除；正式 `wrangler.toml` 未改。所有 LLM 调用都走 `openai_compat` stub，不依赖 Workers AI。
- 浏览器级检查通过 in-app browser 的 DOM 文本确认；截图因桌面窗口不可见未产出（`browser.screenshot` 报 visible tab 限制）。

## 步骤与结果

### 1. 启动与注册

```bash
wrangler dev --config wrangler.walkthrough.toml --ip 127.0.0.1 --port 8790 \
  --persist-to <repo>/.wrangler/m6-walkthrough
curl -s http://127.0.0.1:8790/api/health
# {"ok":true}
```

`POST /api/auth/register` 返回 200 与会话 cookie；随后 `case.list` 返回 `{"rows":[]}`。绑定列表包含 `CASE_ENRICH` / `CASE_PATROL` / `CASE_ATTRIBUTION` / `CASE_REGRESSION` / `DB` / `SESSIONS` / `ASSETS`。

### 2. 巡检开 case（故障态）

- 连接器指向 stub `/search`；`patrolQuery.create` 添加「蓝牙耳机 延迟」与「故障查询」，同一层「走查」；`patrolTask.create` 使用 `zeroResults=true`；`patrolTask.run` 返回 `{ ok: true, enqueued: true }`。
- stub 故障态对两条 query 都返回空数组。几秒后 `case.list` 返回两个 `source = "patrol"`、`status = "new"` 的 case：
  - A：`5e2c6d66-3d2a-44f3-8b15-69dee843ea7f`（蓝牙耳机 延迟）
  - B：`c3cd7693-2ca8-4fd2-b47d-06869ff4aae9`（故障查询）
- `patrolHit.list` 确认 hit 带 `snapshotId` 与冻结 `ruleConfig`。

### 3. 回归通过（规则重放）

- A 依次迁移 `new → triaged → attributed → fixing`；stub 切到修复态；迁移 `→ pending_regression`。
- 自动创建 run `83ffa232-3c29-46a8-8c72-86e5bec5a796`。`case.get.latestRegressionRun`：

```json
{
  "status": "passed",
  "verdictMethod": "rule_replay",
  "reason": null,
  "qjStatus": null
}
```

`regression.list` 的 verdict：

```json
{
  "method": "rule_replay",
  "hits": [],
  "baselineSnapshotId": "f80b830e-9cfe-47a8-8830-c61d7201e43f"
}
```

case 停在 `pending_regression`；随后手动 `→ closed` 成功。

### 4. 回归失败（自动退回修复）

- B 迁移到 `pending_regression`（stub 修复态，但「故障查询」始终返回空）。
- run `86a14036-28e4-4493-a3df-fc8fff51fdb2` 为 `failed`，verdict 记录 `zero_results`；`case.get` 显示 case 已自动回到 `fixing`，时间线出现 `regression_failed` 与系统 `pending_regression → fixing`。

### 5. 复发 reopen

- stub 切回故障态，再次 `patrolTask.run`。
- A（已关闭）自动 `reopened`，`recurrenceCount = 1`；`patrolHit.list` 显示新 hit 回填到 A；B 仍为 `fixing`（未关闭），新 hit 走正常 dedupe，不重复 reopen。

### 6. QueryJudge 成功与失败

- `qjsIntegration.set` 配置 stub `/qj`，`qjsIntegration.get` 返回 `configured: true` 与 `token: "••••"`；D1 中 `qj_integrations.config` 为 `enc:v1:` 开头。
- A 再次进入 `pending_regression`，run `56473c8b-b24b-41a9-84e7-22f1762d35ed`：
  - 本地 `passed`；`qjStatus` 先为 `pending`，D1 的 `qj_round_id = round-walkthrough`；
  - 约 60 秒后队列自投递被消费，`qjStatus = "done"`，`qjMetrics.overall.ndcg = {"5":0.91,"10":0.88,"20":0.85}`，`precision["5"] = 0.6`，`mrr["10"] = 0.95`；时间线出现 `qj_metrics`。
- 把 baseUrl 改为 stub 的 `/qj-fail`（返回 500），`regression.run` 再跑：
  - 本地 run 仍 `passed`；`qjStatus = "failed"`；时间线出现 `qj_failed { code: "qj_unreachable" }`；run.status 与 case 状态未被 QJ 改变。

### 7. 存量 hit 降级（冻结现场缺失）

- 新增 query「存量查询」，巡检再次产生 case C `6a60f753-0d24-4e36-bff9-d8a124230b45`。
- 直接对本地 D1 执行：

```sql
UPDATE patrol_hits
SET snapshot_id = NULL, rule_config = NULL, task_id = 'missing-task-walkthrough'
WHERE case_id = '<C>';
```

- C 迁移到 `pending_regression`；消费者从时间线 evidence 找到 baseline，因冻结配置与 task 都不存在而降级。`regression.list`：

```json
{
  "status": "passed",
  "verdictMethod": "llm_diff",
  "verdict": {
    "method": "llm_diff",
    "passed": true,
    "confidence": 84,
    "degraded": true,
    "degradedReason": "missing_config"
  }
}
```

### 8. 浏览器级检查

- 登录后导航包含「QueryJudge 集成」；`/cases/A` 的正文包含回归卡片：
  - 「回归验证 / 未通过 / 规则重放 / 仍有问题命中，案件已自动退回修复」；
  - 「仍命中的规则：零结果」；
  - 「QueryJudge 测评 / 已完成」与 `NDCG@5 0.910`、`NDCG@10 0.880`、`NDCG@20 0.850`、`PRECISION@5 0.600`、`MRR@10 0.950`。
- `/admin/qj-integration` 正文包含当前配置（baseUrl、projectId、`LLM 评审团（llm_panel）`、`••••`）与表单提示；控制台无错误。

## 验证命令

```text
pnpm -r test
  worker 40 files / 384 tests passed
  core 3 / 9, web 3 / 11, mcp 3 / 10
pnpm --filter web build           # exit 0
pnpm --filter worker exec wrangler deploy --dry-run  # exit 0 (after removing temp config)
```

## 发现与处置

- 走查未发现需要修复的生产缺陷。
- `regression.list` 不返回 `qjRoundId`（DTO 只暴露 qjStatus/qjMetrics）；DB 中该列正常写入，UI 不需要它，保持现状。
- QJ 失败码 `qj_unreachable` 来自 stub 的 `{error}`；UI 只显示通用「QueryJudge 测评失败」，具体码在时间线证据中可查。

## 清理

- 停止 stub 与 `wrangler dev`。
- 删除临时 `packages/worker/wrangler.walkthrough.toml`、`packages/worker/.dev.vars` 与 `.wrangler/m6-walkthrough`。
- 正式 `wrangler.toml`、迁移与测试未受走查影响。
