# T-Q4-seq-reconcile

## 目标
按 **群组ID + SEQ** 对 IM 归档消息做连续性校验，对检测到的 SEQ 缺口通过 REST 端口补拉，并幂等落库。

## 模块
- API：`Q4.seq-reconcile`
- 模块：`I-ARCHIVE`，域 `im`
- 文件：`cloud/im/archive/reconcile/reconcile.ts`

## 依赖端口
| 端口 | 方法 | 说明 |
| --- | --- | --- |
| `RestFetchPort` | `fetchRange(groupId, fromSeq, toSeq)` | 从上游 REST 轮询（T-Q1-callback）按区间补拉归一化消息 |
| `ArchiveStorePort` | `listSeqs(groupId)` / `upsertMany(messages)` | 原始消息表（T-Q4-archive-store），`(groupId, seq)` 唯一键，幂等写入 |
| `IdempotencyPort` | `acquire(key)` / `release(key)` | 幂等键占用与回滚 |

## 流程
1. `validateInput` 校验入参：`groupId` 非空；`fromSeq`/`toSeq` 为非负整数且 `fromSeq <= toSeq`；`requestId` 若提供须非空。
2. 读取 `store.listSeqs(groupId)`；未显式给区间时，默认取已落库最小/最大 SEQ 作为 `[fromSeq, toSeq]`。
3. 以 `requestId`（缺省 `seq-reconcile:{groupId}:{from}-{to}`）占用幂等键；占用失败抛 `IDEMPOTENT_CONFLICT`。
4. `computeGaps` 计算区间内缺失的连续段。
5. 每个缺口按 `maxBatchSize`（默认 200）切片，`fetchRange` 带重试（默认 2 次，退避 `backoffMs * (attempt+1)`，默认 20ms）。
6. 补拉结果做防御性清洗：过滤非本群、越界、非整数 SEQ、重复 SEQ，按 SEQ 升序后 `upsertMany` 落库，累加新增条数到 `fetched`。
7. 补拉后重新 `listSeqs` 并再次 `computeGaps`，剩余缺失 SEQ 展开为 `unresolved`。
8. 任一步骤抛错则 `release(requestId)` 回滚幂等键后原样抛出，允许重试。

## 错误码
- `INVALID_INPUT`：入参非法
- `EMPTY_RANGE`：区间为空（`fromSeq > toSeq`）
- `IDEMPOTENT_CONFLICT`：幂等键已被占用
- `REST_FAILED`：REST 补拉重试耗尽或返回非数组
- `STORE_FAILED`：存储层返回非法计数

## 返回
`ReconcileResult { groupId, gaps, fetched, unresolved }`。

## 测试要点
- 正常路径：存在缺口 → 补拉落库 → `fetched > 0`、`unresolved` 为空。
- 参数非法：空 `groupId`、负 SEQ、`fromSeq > toSeq` 抛 `INVALID_INPUT`。
- 幂等：同一 `requestId` 并发/重复提交，第二次抛 `IDEMPOTENT_CONFLICT`；失败后 `release` 允许重试。
