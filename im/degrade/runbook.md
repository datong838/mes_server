# Q1-degrade Runbook（IM 降级处置手册）

## 1. 适用范围

- 模块：I-ENTRY / 域 im
- 触发场景：IM 发送通道（T-Q1-send-api）不可用、超时、限流，或入口事件（T-Q1-entry-adapter）归一后无法正常投递。
- 目标：保证消息不丢、不重复，按优先级降级到可用通道，并留下可审计记录。

## 2. 降级通道优先级

| 顺序 | 通道 | 说明 | 失败后动作 |
| --- | --- | --- | --- |
| 1 | `im` | 首选，正常 IM 发送 | 进入 webhook |
| 2 | `webhook` | 外部系统回调 | 进入 email |
| 3 | `email` | 邮件兜底 | 进入 queue |
| 4 | `queue` | 延迟重试队列 | 进入 drop |
| 5 | `drop` | 记录 + 告警，人工介入 | 结束 |

实现见 `fallback.ts` 的 `degradeSend`，默认降级顺序为 `DEFAULT_FALLBACK_ORDER`。

## 3. 幂等约定

- 每条消息必须携带 `idempotencyKey`（来自入口事件唯一标识）。
- 同一 `idempotencyKey` 成功投递后再次提交，返回 `ok:true, duplicate:true`，不会重复发送。
- 幂等存储默认内存实现（`createMemoryIdempotencyStore`），生产环境需替换为持久化实现（Redis/DB），保证进程重启后仍幂等。

## 4. 错误码

| 错误码 | 含义 | 处置 |
| --- | --- | --- |
| `INVALID_MESSAGE` | 入参非法（缺 key/target/text 或超长） | 修正上游入参，不重试 |
| `NO_CHANNEL_AVAILABLE` | 所有通道均失败 | 触发告警，人工排查通道健康度 |
| `DUPLICATE_SUPPRESSED` | 重复提交被抑制（结果以 `duplicate:true` 表达） | 无需处理 |

## 5. 故障处置步骤

1. **确认现象**：查看 IM 发送失败率、超时率、限流指标。
2. **确认降级生效**：检查 `degradeSend` 返回的 `attempts` 与最终 `channel`。
3. **通道健康检查**：依次验证 webhook / email / queue 可用性。
4. **若落到 drop**：
   - 检查 `onDrop` 告警是否触发；
   - 从审计日志按 `idempotencyKey` 找回原始消息；
   - 通道恢复后人工重放（重放使用同一 `idempotencyKey`，避免重复）。
5. **恢复验证**：IM 通道恢复后，观察降级比例回落至基线。

## 6. 回滚

- 降级逻辑为纯函数式编排，回滚只需将 `primary` 恢复为 IM 通道并清空 `fallbacks`。
- 幂等存储中的 key 保留，避免回滚期间重复投递。

## 7. 监控与告警

- 指标：各通道尝试次数、成功率、drop 次数、duplicate 次数。
- 告警：`drop` 触发即告警；`NO_CHANNEL_AVAILABLE` 连续出现 3 次升级为 P1。
