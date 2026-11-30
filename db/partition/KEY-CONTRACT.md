# 分区键契约（partition.keyContract）

适用范围：M-infra / partition 域，所有访问分区表 `partition_data`、锚表 `partition_anchor`、锚索引 `partition_key_index` 的代码。
权威上游：T-G3-partition-ready 已批准的路由键 —— 登记月 `created_at`（分区键）、月边界 `business_date`，以及复合 PK/FK 方案。本契约据此把「怎么读」钉死。

## 1. 键集合

| 键 | 类型 | 含义 | 角色 |
| --- | --- | --- | --- |
| tenant | string（非空） | 租户标识 | 强制前缀键；任何读路径都必须携带，缺失即拒绝 |
| id | uuid | 实体标识，锚表主键组成部分 | 锚定位键 |
| created_at | timestamptz | 登记时间，分区键 | 分区剪枝键，必须精确等值或月区间匹配 |
| business_date | date | 业务日期（月边界） | 仅用于锚索引定位，不得单独作为分区表读条件 |
| data_version | int | 载荷数据版本 | 缓存读一致性校验 |

复合键约定：锚表主键为 `(tenant, id)`；分区表主键为 `(tenant, id, created_at)`；
外键 `partition_data (tenant, id, created_at) -> partition_anchor (tenant, id, created_at)`。
因此任何一次对 `partition_data` 的读取，条件里必须同时出现 `tenant`、`id` 与精确（或月区间）的 `created_at`。

## 2. 三种且仅三种合法读路径

### 路径 ① 按 tenant/id（锚点直读）

步骤：
1. 用 `(tenant, id)` 读锚表 `partition_anchor`，取回 `created_at`；
2. 带 `tenant = ? AND id = ? AND created_at = ?` 精确查 `partition_data`。

SQL 形态：`SELECT ... FROM partition_data WHERE tenant = $1 AND id = $2 AND created_at = $3`

期望剪枝的分区键：`created_at`（等值 → 单分区）＋ 分区内前缀 `tenant`，索引键 `(tenant, id, created_at)`。
EXPLAIN 判据：
- `EXPLAIN (ANALYZE, BUFFERS)` 中 `partition_data` 只出现一个分区子计划，其余分区被剪除；
- 访问方式为 Index Scan / Index Only Scan，索引键含 `(tenant, id, created_at)`；
- 不得出现 `Seq Scan on partition_data`，也不得 Append 全部子分区后再 Filter。

### 路径 ② 按自然键（订单号 / 员工号 / 表计号）

步骤：
1. 用自然键 + `tenant` 定位锚索引 `partition_key_index`，取回锚的 `(tenant, id, created_at)`；
2. 带锚 `created_at` 所在月的月边界与 `tenant`，按月批量取载荷；`business_date` 仅在锚索引内部做过滤，不进入分区表扫描条件。

SQL 形态：`SELECT ... FROM partition_data WHERE tenant = $1 AND id = ANY($2) AND created_at >= $3 AND created_at < $4`
（`$3` / `$4` 由锚 `created_at` 所在月的月边界给出，`$2` 为锚定位得到的 id 集合。）

期望剪枝的分区键：`created_at` 月区间（→ 单月分区）＋ `tenant`；锚索引侧键为 `(tenant, natural_key_kind, natural_key)`。
EXPLAIN 判据：
- 只扫描目标月份分区；
- `partition_key_index` 侧为 Index Scan，不得 Seq Scan 全索引；
- 批量条件走 `= ANY(...)` 参数化，不得退化为多轮单行查询（判据：计划中 partition_data 的 loop 次数为 1）。

### 路径 ③ 缓存读（端侧 / 边缘副本）

步骤：
1. 缓存键必须为 `tenant + id + created_at` 三元组，缓存值内保留 `data_version`；
2. 命中后必须比对 `data_version`，与权威源不一致则视为失效；
3. 过期副本（`data_version` 落后，或缺失 `tenant` / `created_at` 任一元组）不得用于余额提交等写决策。

期望剪枝的分区键：缓存未命中时回落到路径 ①（或 ②）的分区键约束，即 `created_at` 单分区 ＋ `tenant`。
EXPLAIN 判据：命中时不产生 SQL；回源时复用路径 ① 判据（单分区、Index Scan on `(tenant, id, created_at)`）。

## 3. 显式禁止

以下查询形态一律拒绝（代码评审阻断 + 运行期校验报 `KEY_CONTRACT_VIOLATION`）：

1. 无 tenant 的跨租户查询：任何 SQL 缺少 `tenant = ?` 条件。
2. 只按 UUID 裸查分区表：`WHERE id = ?` 且既无 `tenant` 也无 `created_at`。
3. 只按业务日期无锚定位：`WHERE business_date = ?` 直接扫分区表（业务日期不是分区键，无法剪枝）。
4. 用 `created_at` 区间却不带 `tenant`；用 `id IN (...)` 做跨租户批量取。
5. 用缓存副本做余额扣减 / 提交，且未校验 `data_version`。

## 4. 与 schema 的关系

`cloud/contracts/schemas/query-key.required.schema.json` 对查询键做结构校验：`tenant`、`id`、`created_at`、`readPath` 必填，`readPath` 只能取 `anchor` / `natural` / `cache`；`natural` 额外要求 `naturalKey` 与 `naturalKeyKind`，`cache` 额外要求 `data_version`。
各读路径的机读表见 `cloud/db/partition/key-paths.csv`。
