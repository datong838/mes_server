-- ============================================================
-- 0005_yield_weight_transfer.sql
-- 2026-12-09 21:30
-- 目的：补齐三处「老系统有设计无数据 / 无此业务」的基础数据表，
--       使 yield-exception / unstarted-demand / order-transfer 三页按设计原样有数据可跑。
--
-- 设计依据（不猜，均有实测出处）：
--   A 标准成品率：老库 productionrate 表存在(goodscode/occurdate/rate/makeoutperson/remark)但 0 行
--                 → 老系统有设计、从未录数；新系统建表承接，不推翻设计。
--   B 单支重：   老库 pubclxx 只有 gg(格式自由: "649.5*20*1mm"/"500ml"/"M20*100") 与 zlbz(★实测是牌号不是重量，4926 行仅 2 行有值)
--                 → 无法从老库推导，必须新建档，不能编造。
--   C 调拨单：   老库 182 张表无任何调拨单；端点 page/orderTransfer 实为「订单转移←khddml 客户变更痕迹」，语义不同源。
--                 → 属新系统新增业务能力，新建表 + 状态机（draft→approved→shipped / cancelled）。
--
-- 回滚：drop table order_transfer, product_unit_weight, product_yield_standard;
-- 幂等：全部 create table if not exists / create index if not exists
-- ============================================================

begin;

-- ── A. 标准成品率（按产品代码 + 生效日，版本化保留历史）──────────────────
create table if not exists product_yield_standard (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null,
  product_code    varchar(64)  not null,          -- = product_spec.code = 排产 cpdm
  standard_rate   numeric(6,3) not null,          -- 标准成品率 %（如 92.500）
  tolerance_pp    numeric(6,3),                   -- 允差（百分点），低于 standard-tolerance 判异常；空=用系统默认
  effective_from  date         not null,
  status          varchar(16)  not null default 'active',
  note            varchar(200),
  created_at      timestamptz  not null default now(),
  updated_at      timestamptz  not null default now(),
  row_version     bigint       not null default 1,
  constraint product_yield_standard_rate_ck check (standard_rate > 0 and standard_rate <= 100),
  constraint product_yield_standard_uq unique (tenant_id, product_code, effective_from)
);
create index if not exists product_yield_standard_code_idx
  on product_yield_standard (tenant_id, product_code, effective_from desc);

-- ── B. 单支重（按产品代码 + 生效日，版本化）──────────────────────────────
create table if not exists product_unit_weight (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null,
  product_code    varchar(64)   not null,
  unit_weight_kg  numeric(12,6) not null,         -- 每支重量 kg
  length_mm       numeric(10,2),                  -- 定尺长度 mm（可空）
  source_kind     varchar(16)   not null default 'manual',  -- manual/drawing/formula
  effective_from  date          not null,
  status          varchar(16)   not null default 'active',
  note            varchar(200),
  created_at      timestamptz   not null default now(),
  updated_at      timestamptz   not null default now(),
  row_version     bigint        not null default 1,
  constraint product_unit_weight_ck check (unit_weight_kg > 0),
  constraint product_unit_weight_uq unique (tenant_id, product_code, effective_from)
);
create index if not exists product_unit_weight_code_idx
  on product_unit_weight (tenant_id, product_code, effective_from desc);

-- ── C. 调拨单（新业务对象：订单改用库存/替代规格交付）──────────────────
-- 状态机：draft →(批准,占库存 reserved) approved →(发货,扣减) shipped
--         draft/approved →(取消,释放) cancelled
-- 铁律：不改原订单数量；批准只占不扣；发货才扣；取消释放。
create table if not exists order_transfer (
  id                        uuid primary key default gen_random_uuid(),
  tenant_id                 uuid not null,
  transfer_no               varchar(32)  not null,          -- TO-YYYY-NNN
  order_no                  varchar(64)  not null,          -- 原订单号（khddml.khddbh 同号）
  customer_order_no         varchar(64),
  customer_code             varchar(32),
  from_spec                 varchar(128),                   -- 原规格
  to_spec                   varchar(128),                   -- 替代规格/库存规格
  qty                       numeric(14,3) not null,         -- 调拨数量
  uom                       varchar(16),                    -- 单位（托/支/kg）
  source_kind               varchar(16)  not null default 'stock',  -- stock=成品库存, wip=在制转成品
  stock_available           numeric(14,3),                  -- 提交时可用库存快照（批准时复校）
  status                    varchar(16)  not null default 'draft',
  related_advance_order_no  varchar(64),                    -- 关联预投单
  reserve_ref               varchar(64),                    -- 占库凭据（inventory_dimension_reservation 关联键）
  approved_at               timestamptz,
  shipped_at                timestamptz,
  cancelled_at              timestamptz,
  cancel_reason             varchar(200),
  created_by                uuid,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  row_version               bigint      not null default 1,
  constraint order_transfer_status_ck check (status in ('draft','approved','shipped','cancelled')),
  constraint order_transfer_qty_ck check (qty > 0),
  constraint order_transfer_uq unique (tenant_id, transfer_no)
);
create index if not exists order_transfer_order_idx  on order_transfer (tenant_id, order_no);
create index if not exists order_transfer_status_idx on order_transfer (tenant_id, status, created_at desc);

commit;

-- 核对（执行后跑）：
-- select 'product_yield_standard', count(*) from product_yield_standard
-- union all select 'product_unit_weight', count(*) from product_unit_weight
-- union all select 'order_transfer', count(*) from order_transfer;
