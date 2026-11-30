# 身份与 FK 方案（T-G3-partition-ready）

> 上游 T-G2-fullbuild 已冻结表身份语义；本文件只描述「分区就绪」前提下的身份与引用方案，不改变已冻结语义。
> 本文件不执行任何 DDL；执行须另开卡并绑定 P01–P10。

## 1. 身份模型三分法

| 代号 | 身份形态 | 主键 | 唯一性范围 | 代表表 |
|---|---|---|---|---|
| I-1 | 全局单 id | `id`（单列） | 全库 | tenant / user / project / customer |
| I-2 | 复合身份 | `(tenant_id, created_at, id)` | 租户内 + 时间有序 | event_log / metric_sample / job_run / audit_trail / attachment / diff_result / import_row / partition_pending / enrollment |
| I-3 | 登记身份 | `(tenant_id, scope, idempotency_key)` | 租户内 + 全时间 | event_log_identity / import_identity |

- I-1 永不分区：它们是**全局引用锚**。若分区，所有 FK 都要携带路由值，成本外溢全库。
- I-2 的 `id` 仍由雪花/UUID 生成、全局唯一，但**库内只保证复合键唯一**；
  单 `id` 点查必须补 `tenant_id` + `created_at`（见 READY-DESIGN §6.2 禁止无键清单）。
- I-3 是唯一能提供**全时间唯一性**的地方，因为分区表的唯一索引无法跨分区。

## 2. 独立身份登记表（I-3）设计

```sql
-- 设计稿，本卡不执行
CREATE TABLE event_log_identity (
  tenant_id        text        NOT NULL,
  scope            text        NOT NULL,
  idempotency_key  text        NOT NULL,
  identity_id      uuid        NOT NULL,
  first_created_at timestamptz NOT NULL,   -- 目标分区路由值
  hit_count        bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, scope, idempotency_key)
);
CREATE UNIQUE INDEX event_log_identity_id_key ON event_log_identity (identity_id);
```

登记表永不分区，因此主键覆盖全时间；`first_created_at` 反向提供分区路由值。

## 2.1 写入流程（幂等）

1. `INSERT ... ON CONFLICT (tenant_id, scope, idempotency_key) DO UPDATE SET hit_count = event_log_identity.hit_count + 1 RETURNING identity_id, first_created_at, (xmax = 0) AS inserted`
2. `inserted = true` → 用 `first_created_at` 作为 `created_at`，走 R1 路径写分区表。
3. `inserted = false` → 重复提交，不写业务行，返回既有 `identity_id`。
4. 补录：`created_at` 由业务时间给定，不由到达时间决定；目标月未建则入 `partition_pending`。

## 3. FK 方案

### 3.1 分层

| 引用方向 | 策略 | 说明 |
|---|---|---|
| I-2 / I-3 → I-1 | **硬 FK** | 目标永不分区，单列 FK 稳定 |
| I-2 → I-3 | **硬 FK** | 指向永不分区登记表 |
| I-2 → I-2 | **携带路由值的复合 FK** | 引用方必须存目标 `tenant_id` + `created_at` |
| I-1 → I-2 | **禁止** | 账本表不得反向引用事实表 |

### 3.2 携带路由值的复合 FK

```sql
-- 设计稿，本卡不执行
ALTER TABLE attachment
  ADD CONSTRAINT attachment_event_log_fk
  FOREIGN KEY (event_log_tenant_id, event_log_created_at, event_log_id)
  REFERENCES event_log (tenant_id, created_at, id);
```

- 复合 FK 的三个列在 `attachment` 中一律 `NOT NULL`。
- 分区后该 FK 仍成立：父表唯一约束必须包含分区键，`(tenant_id, created_at, id)` 满足。
- ATTACH 前必须先建好父表唯一约束，否则 ATTACH 校验失败。

### 3.3 禁止项

- 禁止对 I-2 表建**只含 `id`** 的 FK（分区后无法裁剪、ATTACH 后无法校验）。
- 禁止用触发器 / 应用层「软引用」替代 I-2 → I-2 的复合 FK。
- 禁止 `ON DELETE SET NULL` 作用于路由列（会让行丢失分区归属）。

## 4. 删除与级联

- I-1 删除：`ON DELETE RESTRICT`，由应用走停用标记，不做物理删。
- I-2 删除：优先 `DROP PARTITION` 按月子表整块下线；单行删除仅用于纠错。
- I-3 登记行**永不删除**（幂等凭据），仅在租户整体注销时随租户级清理。

## 5. ATTACH 兼容性检查清单

把 `*_data` 普通表原地 ATTACH 为历史子表前，逐条核对：

1. 表上有 `created_at timestamptz NOT NULL`，且默认值不依赖本地时区。
2. 表上 PK / 唯一约束与父表 `(tenant_id, created_at, id)` 一致（子表可更严，不可更松）。
3. 子表存在与父表同定义的 `CHECK (created_at >= low AND created_at < high)` 边界约束
   —— 这是 ATTACH 免全表扫描的关键。
4. 子表上有与父表一致的复合 FK（含路由列）。
5. 表名沿用 `*_data`，ATTACH 后不改名、不改列、不迁移行、不复制堆。
6. 只读校验：`SELECT count(*) FROM <child> WHERE created_at < low OR created_at >= high;` 必须为 0。

## 6. 迁移期校验查询（只读，供 P02/P03/P08 复用）

```sql
-- 缺路由列的引用方（单列 FK）
SELECT c.conname FROM pg_constraint c
JOIN pg_class t ON t.oid = c.conrelid
WHERE c.contype = 'f'
  AND t.relname IN ('attachment', 'diff_result')
  AND array_length(c.conkey, 1) = 1;
-- 期望：0 行

-- 月边界列类型 / 可空性错误
SELECT table_name, column_name, data_type, is_nullable
FROM information_schema.columns
WHERE column_name = 'created_at'
  AND (data_type <> 'timestamp with time zone' OR is_nullable <> 'NO');
-- 期望：0 行
```

## 7. 风险与回滚

| 风险 | 影响 | 缓解 |
|---|---|---|
| 复合 FK 路由列缺失 | ATTACH 失败 | P03 前置校验；CSV 中 ref_carries_route 必须为 yes |
| 唯一性下沉到分区表 | 跨月重复写入 | 全部走 I-3 登记表，分区表不承担唯一性 |
| 分区键被函数包裹 | 裁剪失效 | 禁止无键清单（READY-DESIGN §6.2）|
| 演进切换乱序 | 双写 / 漏写 | 新边界年份只增新分区，旧分区只读；回滚 = 停写新分区 |
| 误标「已分区」 | 验收失真 | 未执行 P08/P09 前 CSV 的 partition_now 一律为 no |

## 8. 与 CSV 的对应关系

- `decision_code = 1` → I-1，永不分区，`attach_plan = never`。
- `decision_code = 2` → I-2，PK 含 `tenant_id` + `created_at`，`ref_carries_route = yes`。
- `decision_code = 3` → I-3，永不分区，承接全时间唯一性，`read_paths = R3`。
