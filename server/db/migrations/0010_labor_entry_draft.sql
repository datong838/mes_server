-- ============================================================
-- 0010_labor_entry_draft.sql
-- 2026-12-10 06:40
-- 工时录入的「写通道」—— 落在**暂存表**，不碰 labor_entry 生产表。
--
-- 为什么不用 labor_entry：
--   ① labor_entry / labor_entry_data 是 911 的 core+data 拆分表，各 **455,534 行**；
--   ② 写一条要双表同 id/同 created_at 落库，且 report_id 必须指向真实 production_report、
--      employee_id 必须指向 employee（3,460 在职），页面表单目前只有「张师傅 / SC-2026-026」这类示意值；
--   ③ labor_entry 还被 cost_source_allocation 外键引用，脏数据清理要连带成本分配。
--   所以先落草稿：表单填什么就先存什么（人名、单号都是文本），
--   等确认了真实报工单与员工，再由受控命令转入 labor_entry（那是另一步，不在这张表里做）。
--
-- 权限：按「默认放开」—— 读写端点不做权限校验（AUTH_MODE=off）。
-- 回滚：drop table if exists labor_entry_draft;
-- ============================================================

begin;

create table if not exists labor_entry_draft (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null,
  employee_name  varchar(64)  not null,          -- 作业人员（文本，暂不强制匹配 employee）
  recorder_name  varchar(64)  not null,          -- 代录人员
  work_order_no  varchar(64)  not null,          -- 生产单号（文本，暂不强制匹配 production_order）
  process_code   varchar(32),                    -- 工序代码
  work_date      date         not null,
  hours          numeric(6,2) not null,          -- 本次工时（0 < h <= 24）
  note           text,
  status         varchar(16)  not null default 'draft',  -- draft / void
  created_by     varchar(64),
  created_at     timestamptz  not null default now(),
  constraint labor_entry_draft_hours_ck check (hours > 0 and hours <= 24)
);

create index if not exists labor_entry_draft_ix1 on labor_entry_draft (tenant_id, work_date desc);

insert into schema_migrations (version, applied_at)
select 'migrations/0010_labor_entry_draft.sql', now()
where not exists (
  select 1 from schema_migrations where version = 'migrations/0010_labor_entry_draft.sql'
);

commit;
