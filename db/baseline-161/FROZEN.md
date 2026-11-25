# 数据库基线 161 —— 冻结物

> **冻结决定**：2026-11-24 15:47 用户拍板（选项一）。
> 本目录三份文件是 G 线建库的唯一权威输入，**worker 只读，改动即拒**（闸门规则）。

| 文件 | 内容 | 指纹（sha256 前 16） |
|---|---|---|
| `model-proposal.json` | 911 表完整结构（design_version=161-integrated516） | 46f27b78129a99f3 |
| `161全字段字典.csv` | 全字段字典 | 见 genesis 链 |
| `911表当前有效分区路由与时间键总表.csv` | 逐表分区路由 | 见 genesis 链 |

来源：`docs/dbmodule/新MES数据库模型方案/模型整合工作稿/对象目录商品161联合精简候选516/`（原件不动）。

## 使用规则

1. S4 起步子集**从本基线取表定义**，不再用 v0.3 旧文件——差异在源头消化，不留两套真相；
   - 起步 14 表在 161 中的对应：tenant/site/uom/outbox_event/item/warehouse/location/department/employee/legal_entity/audit_event/file_transfer 同名直接取；
   - `idempotency_key`(v0.3) → **`command_receipt` / `command_receipt_fact`**（161 已把幂等并进命令回执体系）；
   - `partner`(v0.3) → **`business_partner`**（+partner_contact/partner_relation 族）；
2. G1/G2 全量迁移与分区按 `911表当前有效分区路由` 落地；
3. 基线变更 = 契约级变更：走组织者流程 + 本文件更新指纹 + 用户确认，worker 无权触碰。
