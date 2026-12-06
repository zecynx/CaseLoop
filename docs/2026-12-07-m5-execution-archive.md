# M5 执行归档

> 控制会话 ledger 的归档（M4 教训：ledger 在 worktree 里会随删除丢失，本文档随分支合并入库）。终审 verdict：**Ready to merge = With fixes**（2 个 Important 修复后复审 Approved）。

## 计划内裁决（Rulings）

| 裁决 | 内容 | 若错的代价 |
|---|---|---|
| Pre-flight | 自动入队仅 `case.transition` 进入 triaged（new/reopened/手动回退三边均触发）；webhook/patrol 开 case 落 new 不入队 | 漏入口 → 该来源 case 不自动归因 |
| T4 计划缺陷 | 计划声称"没有归因动作"是侦察失误——M2 已实现三动作（d0e714c），T4 改定性为原地适配；注册 44 非 47 | 若适配语义错 → 归因确认流断裂（reviewer 重点核对过，无问题） |
| T4(a) | submitAttribution 放开全部状态（M2 的 SUBMITTABLE_STATUSES 门移除）——人类可在任意状态记录假设作为历史 | 非 triaged 提案页面内无法 confirm，需绕道 transition（已知 UX 妥协） |
| T4(b) | confirm 非 triaged 报 invalid_transition 而非 no_pending_attribution——与 reject 对称 | 错误码语义略不精确，无行为影响 |
| T4(c) | attributed + null 指针（经 transition 可达）时 reject 409，走 transition 回退 | 病态状态的合理行为 |
| T5 | query_features 收窄为三字段（设计的热词特征需分词基础设施，平台不具备） | 设计愿景与实现口径漂移，已记录 |
| T8 | attributed→triaged 手动回退边也自动入队（行为合理不改代码），README 补枚举；rejectAttribution 不入队的例外成立 | 文档与实现矛盾若未修会误导运维 |

## 终审（kimi-code-plan-cn/k3-256k）两个 Important（已修复）

1. **陈旧失败提示常显**（`340dda7`）：失败 run 红色提示只看 run.status 不看已有归因——LLM 降级→人工归因的核心路径解决后仍挂误报。修：alert 门控加 `!currentAttribution && !pendingAttribution`。
2. **completed run 被降级**（`4b7c0bd`）：成功收尾后时间线插入抛错会把已完成 run 改写 failed + retry 重复提案。修：catch 的 update 加 `WHERE status='running'` 守卫；原测试改钉新行为。

## 终审跨切裁决（接受，备查）

- **token actor 在 trust=confirm 下无法 confirm 是规格 :36/:90 的核心承诺而非断点**：Agent 在 propose/run/list 能力对等（scope 语法可授予 attribution.*/playbook.*），裁决权默认留人，trust.set 提供显式自动化出口。与"Agent 一等公民"定位自洽。
- 复发链路（reopened→triaged 清指针 + 自动重归因 + recurrenceCount）与规格 :74 完全吻合。
- attribution_runs 无保留策略可接受（累积远慢于 patrol_runs）。

## Post-M5 follow-up 批次

1. 归因可观测性文案：`LLM_FAILED_REASON` 按 llmError code 分文案（未配置≠调用失败）+ reject 事件 payload 补 category（时间线标题用）
2. `latest_snapshot` 证据补 truncated 标志（LLM 应知道列表被截断）
3. running→failed 分支补测试（终审修复后失去唯一覆盖）
4. 待归因 chip 点击时重置其他过滤
5. 设计文档 §3 枚举漂移下次修订补一句
6. 手动归因表单状态门控（非 triaged 提案的页面内 confirm 死路）

## 各任务 parked minors（终审全部 accept，备查）

- T1: status 字面量双声明；PlaybookStep/StepResult 未从 schema 导出；迁移无尾部换行
- T2: update 不查 0 行写入；superRefine 不拒重复步骤类型；playbook.get 输入未 .strict()
- T3: 消息数组未断言长度恰为 2；返回值逐字段重建可简化
- T4: 最新 proposed 用随机 UUID tie-break（confirm 与 pending 两读路径 ORDER BY 相同，不会各取一条）；triaged 拒绝分支多写一次 cases 行；confirm 响应不含 pendingAttribution（T7 无条件 refetch 已覆盖）
- T5: 无 tenantId 交叉校验（纵深防御）；query_features 遇损坏快照整体 failed；三次全列 select 含 rawJson；双 JSON.parse；EVIDENCE_ITEM_LIMIT 硬编码
- T6: run.steps 缺 llm_hypothesis 条目；retry 测试用 null body；凭据解密失败路径无测试；evidence 注释陈旧（数组→{refs, steps}）
- T7: 类目 badge 未走 categoryLabel()；viewer 空节；stale 400 文案；reject modal 无 Esc/focus trap；卡片无组件级测试
- T8: （fix 轮修复）README 枚举漏边、M5 进展句措辞、报告证据对账
