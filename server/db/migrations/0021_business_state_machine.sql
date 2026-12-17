-- 0021_business_state_machine.sql —— B07 状态机登记表与单据事件写入服务
--
-- 内容：
--   1) business_subject 补单据级粒度字段：doc_type（单据类型）、doc_no（单据号）。
--      既有 57 行迁移主体为「表段」共享主体，两列保持为空；新写入的单据级主体由事件服务同时写入。
--   2) 4 张 status 无 CHECK 的业务表按《B07-状态机登记表》补 NOT VALID CHECK：
--      只约束新写入、不校验/不改历史值（supplier_agreement_revision 现存 1 行锚点值
--      LEGACY_DEFAULT_supplier_agreement_revision 因此保留原样，由 D-88 另行处置）。
--
-- 回滚（手工）：
--   alter table business_subject drop constraint if exists business_subject_doc_fields_ck;
--   drop index if exists business_subject_doc_idx;
--   alter table business_subject drop column if exists doc_no, drop column if exists doc_type;
--   alter table material_requisition drop constraint if exists material_requisition_status_ck;
--   alter table material_requisition_line drop constraint if exists material_requisition_line_status_ck;
--   alter table legal_entity drop constraint if exists legal_entity_status_ck;
--   alter table supplier_agreement_revision drop constraint if exists supplier_agreement_revision_status_ck;
-- 回滚只撤约束与列，不动任何历史数据。

alter table business_subject add column if not exists doc_type varchar(64);
alter table business_subject add column if not exists doc_no varchar(128);
create index if not exists business_subject_doc_idx on business_subject (tenant_id, doc_type, doc_no);

alter table business_subject drop constraint if exists business_subject_doc_fields_ck;
alter table business_subject add constraint business_subject_doc_fields_ck
  check ((doc_type is null) = (doc_no is null));

-- 领料单头：聚合枚举 pending / approved / rejected / issued / purchasing / mixed
alter table material_requisition drop constraint if exists material_requisition_status_ck;
alter table material_requisition add constraint material_requisition_status_ck
  check (status in ('pending', 'approved', 'rejected', 'issued', 'purchasing', 'mixed')) not valid;

-- 领料行：pending / approved / rejected / issued / purchasing
alter table material_requisition_line drop constraint if exists material_requisition_line_status_ck;
alter table material_requisition_line add constraint material_requisition_line_status_ck
  check (status in ('pending', 'approved', 'rejected', 'issued', 'purchasing')) not valid;

-- 法人主体：active / inactive
alter table legal_entity drop constraint if exists legal_entity_status_ck;
alter table legal_entity add constraint legal_entity_status_ck
  check (status in ('active', 'inactive')) not valid;

-- 供应商协议修订：draft / published / revoked / superseded
alter table supplier_agreement_revision drop constraint if exists supplier_agreement_revision_status_ck;
alter table supplier_agreement_revision add constraint supplier_agreement_revision_status_ck
  check (status in ('draft', 'published', 'revoked', 'superseded')) not valid;
