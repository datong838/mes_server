# 分区策略契约（Partition Policy Contract）

> 任务卡：T-G3-partition-policy-contract
> 模块：M-infra / 域：partition
> 上游依赖：T-G3-partition-field-contract（全表强制带键契约与逐表决定表）
> 本契约定义在「全表强制带键」契约之上的**按表分区策略配置**。

---

## 1. 范围与定位

本契约规定分区策略记录的结构、唯一性、状态机、生效规则与租户作用域。

- 上游契约（T-G3-partition-field-contract）保证：**每张表都必备租户字段 + 分区字段**，无例外。
- 本契约在此之上，允许**按表粒度**配置分区模式（mode）与生效年月（effective_from）。
- 本契约**不改变表结构**：mode 切换只改策略记录，历史行不迁移。

---

## 2. G1 全表强制带键（无例外）

每张表必须同时具备：

| 表类别 | 租户字段 | 分区字段 |
| --- | --- | --- |
| 业务表 | `tenant_id` | `created_at` |
| 租户身份根表 | 自身 `id`（即租户身份） | `created_at` |

硬性约束：

1. **无表缺字段**：不存在「可能不带键」的例外表。
2. 分区字段均为**普通持久列**，`NOT NULL`。
3. **禁止**使用生成列（generated column）作为分区字段。
4. **禁止**使用可空列（如 `posted_at`）作为分区字段。
5. **禁止**用「当前时间补填」的默认值语义替代真实持久列。

---

## 3. G1 按表粒度自由度

策略记录字段（冻结）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `tenant_id` | string | 租户（片/库）标识 |
| `table_name` | string | 表名 |
| `mode` | enum | `NONE` / `YEAR` / `MONTH` |
| `effective_from` | string | 生效年月，格式 `YYYY-MM`，如 `2028-01` |
| `route_key` | string | 路由键，默认 `created_at` |
| `status` | enum | `draft` / `active` / `superseded` |
| 变更审计 | object | 记录创建/变更的审计信息 |

唯一性：`(tenant_id, table_name)` **联合唯一**，即每租户独立一套策略。

### 3.1 mode 语义

- `NONE`：固定键值，单一逻辑分区。适用于多年不足 1000 行的小表。分区键写死一个固定值，字段与带键查询与大表一致。
- `YEAR`：按年分区。
- `MONTH`：按年-月分区。

### 3.2 典型配置

- 旭德铝制品（单租户单分片）：一套策略。
- 未来大公司租户：各自一套策略，互不影响。
- 可对 3 张大表（`labor_entry` / `production_report_line` / `journal_line`）设 `2028-01` 起 `MONTH`，其余表保持 `NONE`。

---

## 4. 租户作用域（片/库）

全链路按 `tenant_id` 隔离：

1. 策略表主键为 `(tenant_id, table_name)`。
2. 接口入参必须带 `tenant_id`，且从**认证租户**解析，不接受客户端任意指定。
3. 页面先选租户（片/库），再配置该租户下的表策略。
4. 同一张表在不同租户可有不同 `mode` / `effective_from`，互不影响。

---

## 5. 状态机与生效规则

```
draft ──启用──▶ active ──被新版本替代──▶ superseded
```

- `draft`：草稿，未生效。
- `active`：当前生效策略。同一 `(tenant_id, table_name)` 至多一条 `active`。
- `superseded`：被新版本替代的历史策略，保留审计。

启用前置条件（缺一不可）：

1. 通过 **T-G3-key-guard 带键门禁**（全表强制带键校验）。
2. 通过 **P01–P10** 检查项。

变更规则：

- mode 切换**只改策略记录**，不改表结构。
- 历史行**不迁移**。
- 新策略 `effective_from` 必须晚于或等于当前 active 策略的 `effective_from`。

---

## 6. 校验规则（对应 schema）

1. `tenant_id`、`table_name` 非空字符串。
2. `mode` ∈ {`NONE`,`YEAR`,`MONTH`}。
3. `effective_from` 匹配 `^\d{4}-(0[1-9]|1[0-2])$`。
4. `route_key` 默认 `created_at`，非空字符串。
5. `status` ∈ {`draft`,`active`,`superseded`}。
6. `audit` 必填，含 `created_at`、`created_by`、`updated_at`、`updated_by`。
7. 联合唯一 `(tenant_id, table_name)`。

---

## 7. 验收

- G0：策略契约文档 + schema 齐。
- G1：全表强制带键无例外；按表粒度自由度成立（每租户独立一套、同表跨租户互不影响）。
