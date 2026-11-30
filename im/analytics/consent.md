# 存档分析合规说明（Q4.archive-analytics）

## 原则

1. **未授权不纳入存档**：任何会话在缺少用户明确授权（`consent === 'granted'`）时，其消息不写入存档，也不进入任何分析指标。
2. **统计口径**：`report.ts` 中 `generate()` 先按授权状态过滤消息，只有授权会话的 `conversationId` 会进入 `allowed` 集合；质检抽检、助理命中率、确认卡响应时长、异常词告警四类指标均只统计 `allowed` 集合内的数据。
3. **可审计**：报表输出 `excludedUnauthorizedMessages` 字段，记录因未授权被排除的消息数量，便于审计核对。

## 四类指标

| 指标 | 字段 | 说明 |
| --- | --- | --- |
| 质检抽检 | `qualityInspection` | 抽检样本数、通过/失败数、通过率 |
| 助理命中率 | `assistantHitRate` | 助理轮次总数、命中数、命中率 |
| 确认卡响应时长 | `confirmCardLatency` | 卡片总数、已响应数、平均/最大响应时长（毫秒） |
| 异常词告警 | `anomalyWordAlerts` | 告警总数、按级别分布、命中最多的词 Top10 |

## 数据来源

- 存档消息：`cloud/im/archive/reconcile/reconcile.ts`（对账补缺后的完整连续存档）。
- 高危词库与事后扫描：`cloud/im/filter/lexicon.json`、`cloud/im/filter/scan.ts`。

## 保留与删除

- 未授权会话数据不落存档、不参与统计；用户撤回授权后，后续报表不再包含该会话数据。
- 报表仅包含聚合指标，不导出原始消息正文。
