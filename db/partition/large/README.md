# T-G3-partition-large3 — 大表月分区 DDL（M-infra / partition）

本卡产出三张大表的 RANGE 月分区声明、只读核对 SQL 与说明文档。

## 1. 范围与边界

- 本卡只声明分区结构：**不执行 DDL、不回填数据、不 ATTACH 存量堆**。
- 真正的执行、月分区幂等创建与边界维护由 `T-G3-partition-maintenance` 纳管。
- 路由键与身份 / FK 方案来自 `T-G3-partition-ready`，本卡只落到具体 3 张表。

## 2. 目录

| 文件 | 作用 |
| --- | --- |
| `partition.sql` | 声明式分区 DDL（表、分区键、PK/UNIQUE、复合索引、FK） |
| `verify.sql` | 只读核对：catalog 检查 + EXPLAIN 剪枝验证（无 ANALYZE） |
| `README.md` | 本说明 |

## 3. 三张大表

| 表 | 规模 | 语义 |
| --- | --- | --- |
| `labor_entry` | 约 45.9 万行 | 工时记录 |
| `production_report` + `production_report_line` | 合计约 30.7 万行 | 完工上报（头 + 行） |
| `journal_line` | 约 10.3 万行 | 发票明细行 |

## 4. 分区策略

- 全部使用 `PARTITION BY RANGE (created_at)`。
- `created_at` 为 `timestamptz`，写入方必须落 UTC；月边界为
  `[YYYY-MM-01 00:00:00+00, 次月-01 00:00:00+00)`，不含上界。
- `partition.sql` 中的子分区只是种子集合（2024-01 ~ 2024-03），
  维护器需以幂等方式提前预建未来 3 个月的 UTC 月分区。
- 刻意不声明 DEFAULT 分区：DEFAULT 会在 ATTACH 时触发全表扫描，
  并掩盖路由缺失的写入错误，宁可让越界写入显式失败。

## 5. 键原则（最高优先级）

- **K1** 主键与所有唯一约束都必须包含完整分区键 `created_at`：
  如 `PRIMARY KEY (id, created_at)`、`UNIQUE (tenant_id, report_no, created_at)`。
- **K2** 三张大表同步建立复合索引 `(tenant_id, created_at)`，
  保证租户 + 时间的等值前缀扫描只命中单个月分区。
- **K3** 引用方物理携带路由值：`production_report_line` 携带
  `(report_id, created_at)`，`journal_line` 携带 `(journal_id, created_at)`，
  FK 因此可在同月分区内解析，跨月不会产生分区级联查找。
- **K4** `id` 全时间唯一由身份登记 `infra.id_registry` 发放；
  再以复合策略 `PK (id, created_at)` 使该保证在每个分区内部可校验。
  禁止任何本地序列直接生成业务 id。

## 6. 启动前必须执行 P01 - P10

执行 `partition.sql` 之前，必须逐项跑完并留档：

| 编号 | 检查项 | 通过条件 |
| --- | --- | --- |
| P01 | 写入冻结窗口确认 | 目标表无写入流量，维护窗口已公告 |
| P02 | 备份与快照 | 全量备份 + 快照可回滚点已就绪 |
| P03 | 行数基线核对 | 45.9 万 / 30.7 万 / 10.3 万 与基线一致（漂移 < 1%） |
| P04 | `created_at` 质量扫描 | 无 NULL、无 ISO 非法值、无本地时区混入 |
| P05 | 月边界对齐校验 | 全部边界为 `-01 00:00:00+00`（verify.sql V3 = 0 行） |
| P06 | id 唯一性探测 | `id_registry` 覆盖存量 id，distinct = 总行数（V8） |
| P07 | 路由键契约核对 | `T-G3-key-contract` 三路径全部可下推 |
| P08 | 复制 / 订阅兼容 | 逻辑订阅、CDC 链路对分区表已确认支持 |
| P09 | 维护器 dry-run | `T-G3-partition-maintenance` 幂等创建器 dry-run 通过 |
| P10 | 验证基线留存 | `verify.sql` 结果前后对照归档 |

## 7. 查询路径与 EXPLAIN 剪枝验证

所有业务查询必须经 `T-G3-key-contract` 定义的三条路径，且必须携带路由值：

1. **租户 + 时间范围**：`WHERE tenant_id = ? AND created_at >= ? AND created_at < ?`
2. **业务键 + 时间范围**：`WHERE tenant_id = ? AND report_no = ? AND created_at >= ? AND created_at < ?`
3. **id + 路由值**：`WHERE id = ? AND created_at >= ? AND created_at < ?`

验证方式（`verify.sql` P1 - P4，全部 `EXPLAIN (COSTS OFF)`，无 ANALYZE，不产生扫描与写入）：

- 计划中应只出现目标月子分区，例如 2024-03 窗口只出现 `*_p202403`；
- 父表节点应显示 Partition Pruning 生效，未命中分区不出现在 Append 之下；
- 若出现多个月分区或父表全量扫描，说明查询缺少 `created_at` 下推条件，必须改查询而不是加索引。

## 8. 与上游的衔接

- 来自 `T-G3-partition-ready`：路由键 = `(tenant_id, created_at)`，
  id 方案 = 身份登记 + 复合键，引用方携带路由值。本卡在 `partition.sql` 中逐条落实。
- 交给 `T-G3-partition-maintenance`：本卡产出结构定义，维护器负责
  幂等创建未来月分区、边界守护（越界写入显式失败）、以及存量数据按月搬迁后 ATTACH。
  维护器不得修改本卡声明的 PK / UNIQUE / 索引 / FK 语义。

## 9. 快速自检

```bash
set -e
test -s cloud/db/partition/large/partition.sql
grep -qi 'PARTITION BY RANGE' cloud/db/partition/large/partition.sql
test -s cloud/db/partition/large/README.md
test -s cloud/db/partition/large/verify.sql
echo 'VERIFY-PASS: large3 partition ddl present'
```
