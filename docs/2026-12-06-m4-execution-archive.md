# M4 执行归档（重建版）

> 原始 ledger（`.superpowers/sdd/2026-12-06-m4-patrol/progress.md`）随 worktree 删除丢失，本文档由控制会话记录重建。合并提交 `2bc5e6d`（main），终审 verdict：**Ready to merge = With fixes**（2 个 Important 修复后复审 Approved）。

## 计划内裁决（Rulings）

| 裁决 | 内容 | 状态 |
|---|---|---|
| zeroResults 语义 | brief 接口注释"undefined = 规则关闭"与显式公式 `zeroResults !== false` 冲突 → **公式优先（默认开启）**，注释为陈旧计划文本 | 已落实，终审 accept |
| 手动 run vs disabled | `patrolTask.run` 是显式人类意图必须总执行；enabled 过滤完全归 dispatcher；consumer 不复查；任务行不存在 → ack 不写 run | 已落实，终审 accept |
| patrol_create 映射 | 设计 :90 的 patrol_create → 注册动作 `patrol.openCase`（trust.set 要求注册表成员） | 已落实 |
| system actor 信任 | system actor 绕过 dispatch 信任检查 → patrol consumer 自行 resolveTrust（confirm → 只记 hit 不开 case） | 已落实，终审验证 |
| T8 case.list | brief Consumes 列了 case.list，页面以 caseId 链接满足"关联案件" → 功能等价偏离，接受 | 已记录 |

## 走查实证的 Critical（已修复）

`Illegal invocation`：`ctx.fetchFn`/`deps.fetchFn` 以方法形式调用丢失 this 绑定（workerd 要求 fetch 的 this 为 undefined/globalThis），`llm-provider.ts` + `domain/llm.ts` 两处。测试全用注入桩故未暴露；走查实跑 llmProvider.test 502 发现。修复 `a068725`：别名后裸调用 + 严格 this 回归测试 + 实跑 200 证据（走查 §10）。

## 终审 Important（已修复）

1. **系统 Agent 开 case 无审计行**（`2e0e59c`）：consumer 在 patrolOpenCaseCore 成功后 writeAuditLog（action `patrol.openCase`、userId null、detail {deduped, hitCount, runId}、best-effort）；confirm 路径不写。
2. **scope 语法禁大写命名空间**（`c28e4aa`）：SCOPE_PATTERN 放宽为 `[a-zA-Z]+`，新增 `patrolTask.*` 双向回归测试 + 40 个注册动作名全量匹配守护测试 + README 语法一致。

## 终审 Accept 的重点项（不接受修复的理由）

- dispatcher 乐观更新非 CAS：重叠需前一 tick 5 分钟后仍在 dispatch（实际为毫秒级 D1 语句），双投递后果为重复 run（case 原子去重兜底）——低概率低影响，加固留 follow-up。
- LLM 静默降级：README 已诚实披露（runs 仅 D1 可查），非阻塞，但运营商可见性差 → follow-up 批次第一项。
- cap 取最旧 100 条 / 跨层重复 query / hits 重试重复：均有文档披露或 case 去重兜底。

## Post-M4 follow-up 批次（终审确认，非阻塞）

1. `patrolRun.list` 动作 + `/patrol` 页面呈现 `llmError`/`truncated`（LLM 降级运营可见性）
2. dispatcher CAS 守卫（update 带 due 条件 + changes>0 才投递）
3. `parseLayers`/`parseRuleConfig` 单一来源化（consumer 与 actions/patrol.ts 各一份，{} vs null 微差）
4. `patrol_runs`/`patrol_hits` 保留清扫（5 分钟间隔 ≈ 288 runs/天/任务）
5. 巡检页 llmJudge 关闭时省略 `llmThreshold`（防静默覆盖既有值）
6. hits 重试重复写入说明或 (runId, query, rule) 去重

## M3 遗留 minor（随 M4 优先级上升）

- **enrichment 幂等窗口**（M4 已倍增队列流量，建议尽早）
- ReportPage router.push try/catch；scopes `[]` 静默全拒；query maxlength；void router.replace rejection

## 各任务 parked minors（终审全部 accept，备查）

- T1: enum 类型导出 vs 内联字面量；started_at 无默认值（正确，consumer 总提供）
- T2: llmProvider.test admin-only（有意分歧）；502 不审计（与 dispatch 语义一致）；test fetch 无 AbortSignal；2xx 不验 body；baseUrl 不可清空
- T3: zod 未 .strict()；workers_ai 无 signal 超时；10s 无测试锁定；system prompt 未声明围栏语义；choices 空内容分支无直接测试
- T4: dropPct≤0 平凡命中（已在 T6 动作层 min(1) 关闭）；纯空白 category；detail 取整 vs 阈值原样；空串 category 分支无测试
- T5: 证据独立 insert（重试经去重自愈）；hits 允许空数组；snapshotId/severity 省略路径无测试
- T6: ruleConfig 不可重置 NULL（{} 等价）；query create 内存 createdAt 精度；readPermission 重复；limit>100 拒绝而非截断；patrolQuery.delete entityId 无直接测试
- T7: 畸形消息 retry 而非 ack（M3 一致）；send 失败静默跳间隔；run 失败 retry 路径无测试；parse 助手重复
- T8: "、"硬编码 t() 外；viewer 操作列空头；modal 无 Esc/focus trap；loadAll 不清 queryFormErrorKey
- T9: 失败 notice role 应为 alert；test 失败缺 provider 名；workers_ai hasApiKey 渲染误导；apiKey trim 校验发原值；llm_call_failed 文案对 workers_ai 不准确
