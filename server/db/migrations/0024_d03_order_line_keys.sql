-- 0024_d03_order_line_keys.sql —— D03 承接键断点补挂（P-01 / P-02 / D-83）
--
-- 只加承接键列/索引/外键与领料单值域约束，**不回填历史**：
--   · P-01 production_order.sales_order_line_id：新流转（production.releaseOrder）同事务写入；
--     历史 39,035 行保持 null（其中 8,198 行 order_no 与 sales_order 同号，只是弱关联、不是来源键）；
--   · P-02 purchase_order_line.request_line_id：列/FK/索引已存在（fk3 / ix1），本轮只固化语义注释，
--     由服务端写入口校验「请购行存在时必填」，历史 9,209 行保持 null；
--   · D-83 material_requisition(_line) 状态值域：0021 已加 NOT VALID CHECK，本轮校验存量
--     （VALIDATE 不通过即失败，不改任何历史值）并补 raw_status 值域与 01–05→status 映射约束。
--
-- 回滚（手工）：
--   alter table production_order drop constraint if exists production_order_fk8;
--   drop index if exists production_order_ix7;
--   alter table production_order drop column if exists sales_order_line_id;
--   comment on column purchase_order_line.request_line_id is null;
--   alter table material_requisition_line drop constraint if exists material_requisition_line_raw_status_ck;
--   alter table material_requisition_line drop constraint if exists material_requisition_line_raw_status_map_ck;
-- 回滚只撤约束、索引与列，不动任何历史数据。

-- ① P-01：工单 → 订单行承接键（可空：备库来源/历史行不伪造）
alter table production_order add column if not exists sales_order_line_id uuid;
create index if not exists production_order_ix7 on production_order (tenant_id, sales_order_line_id);
alter table production_order drop constraint if exists production_order_fk8;
alter table production_order add constraint production_order_fk8
  foreign key (tenant_id, sales_order_line_id) references sales_order_line (tenant_id, id)
  on update restrict on delete restrict;

-- ② P-02：采购行 → 请购行承接键语义（列/FK 已存在，不改列、不设 NOT NULL 以保留历史）
comment on column purchase_order_line.request_line_id is
  'D03 P-02 承接键：新流转采购行必填且须指向同租户请购行（服务端 REQUEST_LINE_REQUIRED / REQUEST_LINE_NOT_FOUND）；历史 9,209 行为空，只读登记不伪造回填';

-- ③ D-83：领料单头/行状态值域（校验存量；越界新写入被 CHECK 拒绝）
alter table material_requisition_line drop constraint if exists material_requisition_line_raw_status_ck;
alter table material_requisition_line add constraint material_requisition_line_raw_status_ck
  check (raw_status is null or raw_status in ('01', '02', '03', '04', '05')) not valid;

alter table material_requisition_line drop constraint if exists material_requisition_line_raw_status_map_ck;
alter table material_requisition_line add constraint material_requisition_line_raw_status_map_ck
  check (raw_status is null or (raw_status = '01' and status = 'pending')
      or (raw_status = '02' and status = 'approved') or (raw_status = '03' and status = 'rejected')
      or (raw_status = '04' and status = 'issued') or (raw_status = '05' and status = 'purchasing')) not valid;

alter table material_requisition validate constraint material_requisition_status_ck;
alter table material_requisition_line validate constraint material_requisition_line_status_ck;
alter table material_requisition_line validate constraint material_requisition_line_raw_status_ck;
alter table material_requisition_line validate constraint material_requisition_line_raw_status_map_ck;

comment on column material_requisition_line.production_order_id is
  'D03 D-83 承接键：新流转领料行必填工单承接键（服务端 REQUISITION_ORDER_KEY_REQUIRED）；历史 9,407 行缺键只读登记，待业务确认旧源后按 Q0 D-83 补挂';
comment on table material_requisition is
  'D-83 状态机：头 status 由行组成推导（行全同=该值；多值并存=mixed），只登记规则不改历史（实测 4,328 头 0 例外）';
