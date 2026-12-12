-- ============================================================
-- 0007_unit_weight_code_kind.sql
-- 2026-12-09 21:46
-- 原因：product_unit_weight 建表时只按 product_code（产品代码 cpdm）设计，
--       但「未产需求」页算的是「要料 N 支 = 多少吨」——支数是物料需求明细的 rolCount，
--       物料代码是 cldm（如 03010031），与产品代码（XD-01-0278）是两套体系。
--       同一张表要能存「产品单支重」和「物料单重」两种，故加 code_kind 区分。
--
-- backfill：既有行按 product 处理（本表原设计就是产品维度）。
-- 回滚：alter table product_unit_weight drop column code_kind;
-- ============================================================

begin;

alter table product_unit_weight
  add column if not exists code_kind varchar(16) not null default 'product';

alter table product_unit_weight
  drop constraint if exists product_unit_weight_code_kind_ck;
alter table product_unit_weight
  add constraint product_unit_weight_code_kind_ck check (code_kind in ('product', 'item'));

-- 唯一约束改为 (tenant, kind, code, effective_from)
alter table product_unit_weight
  drop constraint if exists product_unit_weight_uq;
alter table product_unit_weight
  add constraint product_unit_weight_uq unique (tenant_id, code_kind, product_code, effective_from);

create index if not exists product_unit_weight_kind_code_idx
  on product_unit_weight (tenant_id, code_kind, product_code, effective_from desc);

commit;
