# partition.ready — 分区就绪设计（T-G3-partition-ready）

> 模块：M-infra ｜ 域：partition
> 上游：T-G2-fullbuild（全量 DDL baseline，表身份语义已冻结，本卡不改）
> 下游：T-G3-key-contract（查询契约写入模型）、P01–P10 专项验收
> 结论：设计签认。**未执行任何分区 DDL**；未执行不得标「已分区」。

## 1. 目标与边界

1. 本卡只产出就绪设计，不执行 `CREATE TABLE ... PARTITION BY`、不执行 `ATTACH PARTITION`。
2. 首期所有候选表均为**普通表**（逻辑名 `*_data`），但必须按「未来可原地 ATTACH」的约束建模：
   - 每表保存同一 `created_at timestamptz NOT NULL`（UTC 月边界普通列，非表达式分区键）；
   - 每表主键为**含路由键的复合主键**（或挂到身份登记表的锚关系）；
   - 每表保存**锚关系**（FK 指向身份登记表或强引用账本）。
3. 冻结语义只读：T-G2 已冻结的表身份（谁的 id、id 是否全局唯一）不得因分区改造而变化。

## 2. 逐表三选一决策规则

每张表在 `route-key-decision.csv` 中逐表给出唯一结论，三选一，不允许「待定」：

- **① 保持普通表（强引用账本）**：被大量 FK 强引用、且被外部系统按单 id 读写的实体表
  （例：`tenant`、`user`、`project`、`customer`）。永远不分区，作为**全局身份源**与引用锚点。
  理由：分区会让每条 FK 都必须携带路由值，成本外溢到全库；这些表数据量小、增长线性可控。
- **② 复合 PK 含路由键**：高频写入、按时间自然增长、查询天然带租户 + 时间范围的事实表
  （例：`event_log`、`metric_sample`、`job_run`、`attachment`）。
  PK = `(tenant_id, created_at, id)`，其中 `tenant_id` 为路由键，`created_at` 为月边界。
- **③ 独立身份登记表**：需要**全时间幂等去重**、但写入分区后无法用唯一索引跨分区保证的表
  （例：`event_log` 的 `idempotency_key`、`import` 的 `source_checksum`）。
  单独建 `*_identity` 登记表（普通表，全局唯一索引）承担唯一性，分区表只承担数据。

## 3. 月边界：UTC timestamptz 普通列 NOT NULL

- 所有分区候选表的月边界列统一命名 `created_at`，类型 `timestamptz`，`NOT NULL`，**存 UTC**。
- 禁止用 `date_trunc('month', x)` 表达式做分区键；分区键必须是**裸列**，才能用 `ATTACH`。
- 边界值一律 `[yyyy-mm-01T00:00:00Z, 下月-01T00:00:00Z)`，左闭右开。
- 时区换算只在展示层做；写入层禁止本地时区落库。

## 4. 晚到补录 / 跨月差分 / 全时间幂等

### 4.1 晚到补录（late arrival）
- 写入路由由 `created_at` 决定，不由到达时间决定；补录行按业务时间落对应月份子表。
- 若目标月份子表尚未创建：写入进入 `partition_pending` 队列表（普通表），由运维/定时任务
  先 `CREATE TABLE ... PARTITION OF` 再回放；**禁止**把晚到行写进当前月子表。
- 允许的迟到窗口：业务上不设上限；仅受 `_data` → 子表 ATTACH 的历史边界约束（见 §7）。

### 4.2 跨月差分（cross-month diff）
- 差分以 `(tenant_id, created_at)` 为坐标系；跨月的增减量按**目标月**结算，不按「当前月」结算。
- 差分结果表 `diff_result` 同样带 `created_at` + 复合键，保证差分本身也可被分区 / ATTACH。

### 4.3 全时间幂等（global idempotency）
- 幂等键唯一性由**身份登记表**（③）保证：`UNIQUE(tenant_id, scope, idempotency_key)`，
  该表为普通表、永不分区，因此唯一性跨全部时间成立。
- 分区表侧以 `(tenant_id, created_at, id)` + 登记表回填的 `identity_id` 落库，
  重复提交仅追加「命中计数」，不产生第二行业务数据。

## 5. 引用方必须携带目标路由值（键原则）

- 任何指向候选分区表的 FK / 逻辑引用，**引用方必须同时保存目标的 `tenant_id` 与 `created_at`**
  （即「携带目标路由值」），使 join 可在单分区内完成。
- 例：`attachment` 引用 `event_log` 时必须同时保存 `event_log_tenant_id`、`event_log_created_at`、`event_log_id`。
- 指向 ① 强引用账本表的引用不受此约束（那些表永不分区）。

## 6. 查询契约写入模型（键原则-最高，对齐 T-G3-key-contract）

### 6.1 三种带键读路径（唯一允许的读形态）
1. **R1 精确路由读**：`WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3 AND id = $4`
   —— 命中单分区，O(1) 分区裁剪。
2. **R2 范围裁剪读**：`WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3`
   —— 列表/分页，必须带租户 + 时间区间（游标分页）。
3. **R3 幂等键读**：`WHERE tenant_id = $1 AND scope = $2 AND idempotency_key = $3` 走身份登记表，
   再用返回的 `(created_at, id)` 做 R1 回表。

### 6.2 禁止无键清单（命中即拒绝上线）
- 禁止 `WHERE id = $1`（无 `tenant_id` / 无 `created_at`）对候选表做点查。
- 禁止 `SELECT ... FROM <候选表> LIMIT n` 全表扫。
- 禁止 `WHERE created_at::date = ...` 等**函数包裹分区键**的写法（破坏裁剪）。
- 禁止跨租户 `JOIN` 不带两侧 `tenant_id` 等值条件。
- 禁止 `ORDER BY` 无时间区间兜底的分页（深翻页必须带 `created_at` 游标）。
- **未在 CSV 中给出带键读路径的表，不得标「分区就绪」。**

## 7. 粒度可演进路径（自由度交给客户数据规模）

- 当前默认：**单租户小数据（如旭德）→ 单键 / 年级键、不分区**，就用普通 `_data` 表。
- 大客户 → 按月分区：`PARTITION BY RANGE (created_at)`，月粒度。
- 演进机制：从某年起换用**新的分区数值边界**，新写入自动落新分区；旧分区保持原边界不动，
  只读保留。
- **首期 `_data` 普通表也保存同一 `created_at` + 复合键 + 锚关系**，因此未来创建匹配父表后，
  可把旧 `_data` 作为**有确定边界的历史子表原地 `ATTACH`**：
  - 无需逐行复制堆；
  - 不改表结构；
  - 不迁移历史行。
- 结论：分区与否是**部署期策略**，不是模型期选择；同一份模型可服务「长期不分区」与「按月分区」。

## 8. P01–P10 专项验收计划（未执行不冒已分区）

| 编号 | 验收项 | 通过判据 | 执行状态 |
|---|---|---|---|
| P01 | 月边界列契约 | 全部候选表 `created_at timestamptz NOT NULL`，无表达式分区键 | 计划 |
| P02 | 复合键完整性 | ② 类表 PK 含路由键；① 类表不分区；③ 类表唯一索引在登记表 | 计划 |
| P03 | 携带路由值 | 引用方均含目标 `tenant_id` + `created_at` | 计划 |
| P04 | 带键读路径 | R1/R2/R3 三类路径可枚举，禁止无键清单零命中 | 计划 |
| P05 | 晚到补录 | 补录落目标月子表，未创建则入 pending，无越月写入 | 计划 |
| P06 | 跨月差分 | 差分按目标月结算，结果表可 ATTACH | 计划 |
| P07 | 全时间幂等 | 重复提交仅命中登记表，业务表零重复行 | 计划 |
| P08 | ATTACH 演练 | `_data` 原地 ATTACH 成功，行数/结构不变 | 计划 |
| P09 | 分区裁剪 | R1/R2 的 EXPLAIN 仅扫目标分区 | 计划 |
| P10 | 演进切换 | 新边界年份后新写入落新分区，旧分区只读 | 计划 |

> 全部 P 项状态为「计划」。**P08/P09 未执行前，任何表不得标记「已分区」。**

## 9. 签认

- 逐表决策：见 `route-key-decision.csv`（每表三选一，无空缺）。
- 身份 / FK 方案：见 `identity-fk-plan.md`。
- 签认项：月边界 UTC timestamptz 普通列 NOT NULL ✔；晚到补录 ✔；跨月差分 ✔；全时间幂等 ✔；
  引用方携带目标路由值 ✔；三种带键读路径 + 禁止无键清单 ✔；粒度演进与 `_data` 原地 ATTACH ✔。
- 本卡不产生任何 DDL 变更；T-G2 baseline 的表身份语义保持不变。
