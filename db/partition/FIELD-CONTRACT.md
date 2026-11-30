# 分区字段契约（Partition Field Contract）

> 模块：M-infra / 域：partition
> 任务卡：T-G3-partition-field-contract
> 状态：已批准（P01 前置条件）

## 1. 目的与范围

本契约定义全库 **164 张表** 的租户字段与分区字段的强制要求，并给出逐表分区决定。

- 全表带键是**硬约束、无豁免表**。
- 逐表决定（保持普通 / 未来分区键 / 独立身份登记）只决定**分区策略**，不改变全表带键。
- 字段存在 ≠ 分区就绪。P01 不接受仅验列存在，须有本已批准字段契约与键方案；P01–P10 全过才真正启用分区。

## 2. 全表字段预置（164/164）

| 表类别 | 数量 | 租户字段 | 分区字段 |
| --- | --- | --- | --- |
| 业务表 | 163 | `tenant_id` | `created_at` |
| tenant 身份根表 | 1 | 主键 `id`（即租户身份，方案27 §根 tenant 引用 id，不塞冗余 `tenant_id` 列） | `created_at` |
| **合计** | **164** | 164/164 具备 | 164/164 具备 |

### 2.1 字段定义

- `tenant_id`：业务表租户字段。普通持久列，`NOT NULL`，类型 `uuid`（或与 tenant.id 同型），引用 `tenant(id)`。合法范围：非空、非全零 UUID。
- `id`（仅 tenant 根表）：租户身份根表主键，即租户字段本身。普通持久列，`NOT NULL`，`uuid` 主键。
- `created_at`：分区字段。普通持久列，`NOT NULL`，类型 `timestamptz`。合法范围：`>= '2000-01-01T00:00:00Z'` 且 `<= now() + 1 day`（防未来时间伪造）。

### 2.2 禁止事项（硬红线）

- 禁止用**生成列**（GENERATED / 计算列）冒充 `created_at` 或 `tenant_id`。
- 禁止用**未知历史时间**（如 `1970-01-01`、`0001-01-01`）补填。
- 禁止用**当前时间**（`now()`）在迁移/回填时补填历史行。
- 禁止用**可空 `posted_at`** 等业务日期列冒充路由键。
- `created_at` 是**登记时间**（行写入时刻），不是业务日期（如过账日、交易日）。

## 3. 逐表决定（三选一）

每张表在 `table-partition-decision.csv` 中标注：

1. **保持普通**（`plain`）：当前不分区，字段齐备，未来可原地演进。
2. **未来分区键**（`future_partition`）：声明未来分区键与粒度（如 `month` / `year`），并给出起始年份。
3. **独立身份登记**（`identity`）：tenant 身份根表，以 `id` 为租户字段、`created_at` 为分区字段，独立登记。

CSV 列：`table_name,category,tenant_field,partition_field,decision,granularity,start_year,rationale,reference`。

## 4. 粒度可演进（演进路径）

- 当前单租户小数据（如旭德单租户单分片）可用**单键或年级键不分区**。
- 设计必须支持从某一年（如 **2027**）起换用新分区数值，写入自动落新分区。
- 首期 `_data` 建**普通表**，也从第一天保存同一 `created_at` + 复合键 + 锚关系。
- 未来创建匹配父表，把整个旧 `_data` 作为**有确定边界的历史子表原地挂入**（`ATTACH PARTITION`），无需逐行复制堆、不改表结构、不迁移历史行。

### 4.1 演进步骤（示例）

```sql
-- 首期：普通表，已带 created_at + tenant_id
CREATE TABLE ledger_entry_data (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenant(id),
  created_at timestamptz NOT NULL,
  ...
);

-- 未来：创建匹配父表
CREATE TABLE ledger_entry (
  id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  created_at timestamptz NOT NULL,
  ...
) PARTITION BY RANGE (created_at);

-- 旧 _data 作为有确定边界的历史子表原地挂入
ALTER TABLE ledger_entry ATTACH PARTITION ledger_entry_data
  FOR VALUES FROM ('2000-01-01') TO ('2027-01-01');

-- 2027 起新分区
CREATE TABLE ledger_entry_2027 PARTITION OF ledger_entry
  FOR VALUES FROM ('2027-01-01') TO ('2028-01-01');
```

## 5. 自由度

- 中小客户（旭德单租户单分片）可长期不分区。
- 大客户接入按月分区。
- 切换只改**父表边界定义**，不改子表结构、不迁移历史行。

## 6. 纪律

- P01 不接受仅验列存在，须有本已批准字段契约与键方案。
- P01–P10 全过才真正启用分区。
- 字段 schema 见 `cloud/contracts/schemas/partition-field.required.schema.json`。
