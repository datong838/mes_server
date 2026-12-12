-- ============================================================
-- 0011_material_requisition.sql
-- 2026-12-12 14:2x
-- 物料需求申请（车间/部门要料）三表 + 成品率标准表，补入迁移序列。
--
-- 为什么现在补这个文件（根因，不是"顺手加个 DDL"）：
--   这三张表 2026-12-09 是在**正式库 mes_shard_01 上手工建的**（执行记录见
--   tasknet/治理-未闭环8条-20261209/_archive/2026-12/04-执行记录/19-物料需求申请迁移执行记录.md），
--   DDL 从未写进 migrations —— 所以演练库 mes_911_ddl_probe 里根本没有这三张表，
--   /api/tnet/material-requisition/list 在该库直接 42P01，页面只能空态。
--   这是"结构只落了一次、不可复现"的典型：任何新环境都会重现同一个 42P01。
--   本文件把结构纳入可复现序列；数据仍由 19 号记录的迁移口径（legacy.full.materialNeed*）提供。
--
-- 与正式库一致性：本文件 DDL 由
--   pg_dump -d mes_shard_01 --schema-only -t public.material_requisition \
--     -t public.material_requisition_line -t public.material_requisition_binding \
--     -t public.product_yield_standard
--   导出结果逐列/逐约束/逐索引对齐（约束名、列类型、默认值均相同），仅改为 if not exists 幂等写法。
--
-- product_yield_standard 本次**只建表不灌数**：老库只有实际完工量（wlxhFinishedQuan 718 行），
--   没有"成品率标准"口径的数据来源，标准从哪来（工艺定额/历史统计）属业务决策，归 H6 专题。
--
-- 回滚：drop table if exists material_requisition_binding, material_requisition_line,
--       material_requisition, product_yield_standard;
-- ============================================================

begin;

create table if not exists material_requisition (
  id                       uuid primary key default gen_random_uuid(),
  tenant_id                uuid        not null,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  row_version              bigint      not null default 1,
  requisition_no           varchar(64) not null,          -- 老库 sqdh
  requested_on             date,                          -- 老库 sqrq
  requesting_department_id uuid,                          -- 老库 sqbm → department.code
  requested_by_id          uuid,                          -- 老库 zdrdm → employee.code
  status                   varchar(24) not null default 'pending',  -- 按明细 iState 聚合
  source_kind              varchar(64),
  legacy_doc_id            varchar(200),                  -- 溯源：materialNeedCata#...
  constraint uq_material_requisition_no unique (tenant_id, requisition_no)
);

create table if not exists material_requisition_line (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid        not null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  row_version          bigint      not null default 1,
  requisition_id       uuid        not null
    constraint material_requisition_line_requisition_id_fkey
    references material_requisition(id) on delete cascade,
  line_no              integer     not null,              -- 老库 cx
  item_id              uuid,                              -- 老库 cldm → item.code（4 条源数据缺档，保留 null）
  requested_qty        numeric(20,6),                     -- needQuantity
  approved_qty         numeric(20,6),                     -- auditQuantity
  issued_qty           numeric(20,6),                     -- getedQuantity
  uom_id               uuid,                              -- 老库无单位，全空（页面显示 —，不猜）
  needed_on            date,                              -- needDate
  status               varchar(24),                       -- pending/approved/rejected/issued/purchasing/mixed
  raw_status           varchar(8),                        -- 老系统原码 01–05
  purpose              varchar(200),                      -- needReason
  issued_to_id         uuid,                              -- lyyPerson → employee.code
  approved_by_id       uuid,                              -- auditPerson → employee.code
  approved_at          timestamptz,
  approved_vendor_id   uuid,                              -- auditGysdm
  allow_buy_on         date,                              -- allowBuyDate
  production_order_id  uuid,                              -- bindWfddbh → production_order
  note                 varchar(500),
  source_kind          varchar(64),
  legacy_doc_id        varchar(200),
  constraint uq_material_requisition_line unique (requisition_id, line_no)
);

create table if not exists material_requisition_binding (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          uuid        not null,
  created_at         timestamptz not null default now(),
  requisition_line_id uuid       not null
    constraint material_requisition_binding_requisition_line_id_fkey
    references material_requisition_line(id) on delete cascade,
  bind_kind          varchar(32) not null,                -- equipment / equipment_doc_level / sales_order_line
  bind_ref           varchar(120),
  source_kind        varchar(64),
  legacy_doc_id      varchar(200)
);

create table if not exists product_yield_standard (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid        not null,
  product_code   varchar(64) not null,
  standard_rate  numeric(6,3) not null,
  tolerance_pp   numeric(6,3),
  effective_from date        not null,
  status         varchar(16) not null default 'active',
  note           varchar(200),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  row_version    bigint      not null default 1,
  constraint product_yield_standard_rate_ck check (standard_rate > 0 and standard_rate <= 100),
  constraint product_yield_standard_uq unique (tenant_id, product_code, effective_from)
);

create index if not exists ix_material_requisition_dept
  on material_requisition (tenant_id, requesting_department_id);
create index if not exists ix_material_requisition_status
  on material_requisition (tenant_id, status);
create index if not exists ix_material_requisition_line_req
  on material_requisition_line (tenant_id, requisition_id);
create index if not exists ix_material_requisition_binding_line
  on material_requisition_binding (tenant_id, requisition_line_id);
create index if not exists product_yield_standard_code_idx
  on product_yield_standard (tenant_id, product_code, effective_from desc);

commit;
