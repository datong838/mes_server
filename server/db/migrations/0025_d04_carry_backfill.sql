-- 0025_d04_carry_backfill.sql —— D04 承接键历史补挂（P-01 / P-02 / D-83 uom）
--
-- 按用户 2026-12-17 批准的 D03 五源复核建议方案（evidence/D03-承接键补挂.md §8.4）：
--   · P-01 旧 khddnr(wfddbh,cx) 可还原订单行 → 建逐行来源映射表 production_order_sales_line_map；
--          单订单行工单主列 production_order.sales_order_line_id 由回填脚本写入（5,400 张）；
--          多订单行工单主列保持 null，逐行映射入表（2,796 张 / 9,466 行）；全部映射 14,866 行。
--   · P-02 旧 cljhcgdnr(sqdh,sqdcx) 命中 materialNeedDetails → 新 material_requisition_line；
--          purchase_order_line 新增 material_requisition_line_id（与 request_line_id 并存：
--          前者承接真实领料申请来源，后者留给请购单链路）；历史 8,313 行由回填脚本写入。
--   · D-83 uom 补迁不改结构（uom_id 列已有），回填脚本从 item.primary_uom_id 补 9,404 行。
--
-- 本迁移只建结构，不改任何业务数据；数据回填由 scripts/d04-carry-backfill.ts --apply
-- （备份 data_carry_backup + 单事务 + 复核计数 + 幂等）执行。
--
-- 回滚（手工，先撤销回填再撤结构）：
--   drop table if exists production_order_sales_line_map;
--   alter table purchase_order_line drop constraint if exists purchase_order_line_fk9;
--   drop index if exists purchase_order_line_ix5;
--   alter table purchase_order_line drop column if exists material_requisition_line_id;
--   alter table material_requisition_line drop constraint if exists material_requisition_line_tenant_id_id_uq;

-- ① P-01：工单 ↔ 订单行逐行来源映射（历史老库 khddnr wfddbh+cx 还原；新流转逐行来源仍以 production_source_origin 为准）
create table if not exists production_order_sales_line_map (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  production_order_id uuid not null,
  sales_order_line_id uuid not null,
  basis text not null,
  legacy_ref text not null,
  source_quantity numeric,
  created_at timestamp with time zone not null default now()
);
alter table production_order_sales_line_map drop constraint if exists production_order_sales_line_map_uq;
alter table production_order_sales_line_map add constraint production_order_sales_line_map_uq
  unique (tenant_id, production_order_id, sales_order_line_id);
create index if not exists production_order_sales_line_map_ix1
  on production_order_sales_line_map (tenant_id, sales_order_line_id);
alter table production_order_sales_line_map drop constraint if exists production_order_sales_line_map_fk1;
alter table production_order_sales_line_map add constraint production_order_sales_line_map_fk1
  foreign key (tenant_id, production_order_id) references production_order (tenant_id, id)
  on update restrict on delete restrict;
alter table production_order_sales_line_map drop constraint if exists production_order_sales_line_map_fk2;
alter table production_order_sales_line_map add constraint production_order_sales_line_map_fk2
  foreign key (tenant_id, sales_order_line_id) references sales_order_line (tenant_id, id)
  on update restrict on delete restrict;
comment on table production_order_sales_line_map is
  'D04 P-01 历史承接键补挂：老库 khddnr(wfddbh=工单号, cx=行号) 逐行还原的订单行来源映射（basis=legacy_khddnr_wfddbh）；单订单行工单同时写 production_order.sales_order_line_id，多订单行工单主列为空、逐行映射以本表为准；新流转逐行来源以 production_source_origin 为准';

-- ② P-02：采购行 → 领料申请行承接键（与 request_line_id 并存；历史 8,313 行有旧源，896 行直采无源）
alter table material_requisition_line drop constraint if exists material_requisition_line_tenant_id_id_uq;
alter table material_requisition_line add constraint material_requisition_line_tenant_id_id_uq
  unique (tenant_id, id);

alter table purchase_order_line add column if not exists material_requisition_line_id uuid;
create index if not exists purchase_order_line_ix5
  on purchase_order_line (tenant_id, material_requisition_line_id);
alter table purchase_order_line drop constraint if exists purchase_order_line_fk9;
alter table purchase_order_line add constraint purchase_order_line_fk9
  foreign key (tenant_id, material_requisition_line_id) references material_requisition_line (tenant_id, id)
  on update restrict on delete restrict;
comment on column purchase_order_line.material_requisition_line_id is
  'D04 P-02 承接键：老库 cljhcgdnr(sqdh,sqdcx) 还原的领料申请行来源（新 material_requisition_line）；历史 8,313 行有旧源已补挂，896 行直采（sqdh 空）无源只读登记；新流转由 createPurchaseOrderLine 校验并写入';
comment on column purchase_order_line.request_line_id is
  'D03 P-02 承接键：请购行来源（purchase_request_line 链，当前 0 行结构空壳）；真实历史来源 carrier 见 material_requisition_line_id（D04 补挂 8,313 行）';

-- ③ D-83：领料行 uom_id 语义注释（结构已有；数据由回填脚本按 item.primary_uom_id 补 9,404 行）
comment on column material_requisition_line.uom_id is
  'D-83 计量单位：历史 9,408 行全空，D04 按物料主数据 item.primary_uom_id 补 9,404 行（4 行无物料主数据保持空）';
