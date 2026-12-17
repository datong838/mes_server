-- P12-1：派工单落库（2026-12-13 用户定：派到人、新建 dispatch_*、派工权=计划员/班组长/车间主任）
--
-- 为什么新建而不复用 schedule_*：
--   schedule_* 是「排产」语义（到设备/班组、带版本与回滚），派工是「执行」语义（到人、可改派、可完成）。
--   混用会把排产版本链搅乱，且 schedule_assignment 没有 employee_id。
--
-- 关键约束：
--   · dispatch_item.assignee_employee_id NOT NULL —— 待办只能来自「派到人」，这是用户定的铁律；
--   · 工序沿用老库工序码 pubgyxx.gydm（page/my-work 的工序分布同源，才能对上本岗）；
--   · 完成回写只关联 production_report，不重复造产出事实。
--
-- 幂等：全部 if not exists，可重复执行。

create table if not exists dispatch_order (
    id                       uuid primary key default gen_random_uuid(),
    tenant_id                uuid not null,
    dispatch_no              text not null,
    dispatch_date            date not null,
    team_id                  uuid,
    shift_id                 uuid,
    dispatched_by_employee_id uuid not null,
    status                   text not null default 'issued' check (status in ('issued', 'closed')),
    note                     text,
    created_at               timestamptz not null default now(),
    updated_at               timestamptz not null default now(),
    row_version              bigint not null default 1,
    constraint dispatch_order_no_unique unique (tenant_id, dispatch_no)
);

create table if not exists dispatch_item (
    id                     uuid primary key default gen_random_uuid(),
    tenant_id              uuid not null,
    dispatch_order_id      uuid not null references dispatch_order (id) on delete cascade,
    production_order_id    uuid,
    order_no               text,
    product_code           text,
    process_code           text not null,
    process_name           text,
    planned_qty            numeric(18, 6),
    uom                    text,
    assignee_employee_id   uuid not null,
    status                 text not null default 'pending'
                             check (status in ('pending', 'accepted', 'done', 'cancelled')),
    accepted_at            timestamptz,
    done_at                timestamptz,
    report_id              uuid,
    note                   text,
    created_at             timestamptz not null default now(),
    updated_at             timestamptz not null default now(),
    row_version            bigint not null default 1
);

-- 测试库只建了记录类基表（无 employee），FK 用守卫块：有 employee 才挂，保证迁移在各分片都能跑
do $$
begin
    if to_regclass('public.employee') is not null
       and not exists (select 1 from pg_constraint where conname = 'dispatch_item_assignee_fk') then
        alter table dispatch_item
            add constraint dispatch_item_assignee_fk
            foreign key (assignee_employee_id) references employee (id);
    end if;
end $$;

create index if not exists dispatch_order_tenant_date_idx
    on dispatch_order (tenant_id, dispatch_date desc);
create index if not exists dispatch_item_tenant_assignee_status_idx
    on dispatch_item (tenant_id, assignee_employee_id, status);
create index if not exists dispatch_item_order_idx
    on dispatch_item (dispatch_order_id);
