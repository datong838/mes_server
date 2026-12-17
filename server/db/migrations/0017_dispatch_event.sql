-- P12-4：派工改派/撤销留痕（2026-12-13 用户令：改派与撤销必须留痕，跨班组要拦）
-- 只追加、不更新：每条事件记录「谁把哪条派工从谁改到谁、因为什么」。
-- 幂等：if not exists。

create table if not exists dispatch_event (
    id                uuid primary key default gen_random_uuid(),
    tenant_id         uuid not null,
    dispatch_item_id  uuid not null references dispatch_item (id) on delete cascade,
    action            text not null check (action in ('reassign', 'cancel')),
    from_employee_id  uuid,
    to_employee_id    uuid,
    by_employee_id    uuid not null,
    reason            text,
    created_at        timestamptz not null default now()
);

create index if not exists dispatch_event_item_idx
    on dispatch_event (tenant_id, dispatch_item_id, created_at desc);
