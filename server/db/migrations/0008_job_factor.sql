-- ============================================================
-- 0008_job_factor.sql
-- 2026-12-09 22:16
-- 用户决策③：职务系数表要做，但默认放开权限。
--
-- 业务语义（来自 jobSystemVisual 页设计注释）：
--   计件系数以「挤压主机手 = 1.00」为基准，其他职务按技能与强度折算；
--   不是每人工资数，工资 = 工价 × 系数 × 产量。
--   所以**改一个系数会动一整个职务的人** → 必须版本化：改系数出新版本，旧版本留历史。
--
-- 老库实况：182 张 legacy 表无此业务对象；端点 job-system 返回的是「模块×操作权限点」
--           （sys_power 214 行），语义不同源，不能顶替。
--
-- 权限：按用户决策「默认都放开」—— 本表不设行级鉴权，读写端点不做权限校验。
-- 回滚：drop table job_factor;
-- ============================================================

begin;

create table if not exists job_factor (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null,
  role_code      varchar(32)  not null,          -- JT-01
  role_name      varchar(64)  not null,          -- 挤压主机手
  department     varchar(64),                     -- 挤压车间
  process_name   varchar(64),                     -- 挤压
  factor         numeric(8,4) not null,           -- 计件系数（基准 1.0000）
  trial_factor   numeric(8,4),                    -- 试用期系数
  pay_kind       varchar(16)  not null default 'piece',  -- piece 计件 / time 计时 / fixed 固定
  holder_count   integer,                         -- 在岗人数（可选，便于看影响面）
  prev_factor    numeric(8,4),                    -- 上一版系数（便于看变化）
  effective_from date         not null,
  status         varchar(16)  not null default 'active',
  note           varchar(200),
  created_at     timestamptz  not null default now(),
  updated_at     timestamptz  not null default now(),
  row_version    bigint       not null default 1,
  constraint job_factor_ck check (factor >= 0 and factor <= 10),
  constraint job_factor_pay_ck check (pay_kind in ('piece', 'time', 'fixed')),
  constraint job_factor_uq unique (tenant_id, role_code, effective_from)
);
create index if not exists job_factor_code_idx
  on job_factor (tenant_id, role_code, effective_from desc);
create index if not exists job_factor_dept_idx
  on job_factor (tenant_id, department, status);

commit;
