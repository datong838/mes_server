-- 0026_b04_im_push_outbox.sql —— B04 · IM 推送出站表（Q4 三路径 P1）
--
-- 为什么新建表（不扩 im_archive_message）：
--   im_archive_message 是企业微信拉取式归档（只读、10 列、当前仅 1 群 5 条 text），
--   不是推送网关；出站幂等、失败重试、发送状态都需要独立载体。
--   归档表列数保持 10 不变（gate.py check 断言）。
--
-- 口径（Q4 §2 三路径）：
--   ① 推送（通知）：任务创建/受阻/超期/办结 → 群卡片（标题 + 承接岗 + 到期 + 深链），
--      只推卡片不推正文/金额/密钥；发送≠送达≠已读≠已办；
--   ② 认领（仅岗位池任务）：群内点卡片「认领」→ 深链回 MES → 任务 PATCH claim（首个生效）；
--      定向任务（to_employee_id 非空）卡片不发认领链接；
--   ③ 回执（系统内）：办理/批准/关闭一律系统内 PATCH，回执落 command_receipt；
--      本表只记「发过什么」，不承载任务状态。
--
-- 幂等：全部 if not exists，可重复执行。
-- 回滚（手工）：drop table if exists im_push_outbox;

create table if not exists im_push_outbox (
    id               uuid primary key default gen_random_uuid(),
    tenant_id        uuid not null,
    task_id          text not null,
    event_type       text not null,
    group_id         text not null,
    idempotency_key  text not null,
    status           text not null default 'pending'
                     check (status in ('pending', 'sent', 'failed')),
    msg_id           text,
    attempts         integer not null default 0,
    last_error       text,
    payload          jsonb,
    created_at       timestamptz not null default now(),
    sent_at          timestamptz,
    constraint im_push_outbox_idem_uq unique (tenant_id, idempotency_key)
);

-- 发送状态扫描（pending 重试）与按任务核对（送达对账）。
create index if not exists im_push_outbox_status_idx
    on im_push_outbox (tenant_id, status, created_at);

create index if not exists im_push_outbox_task_idx
    on im_push_outbox (tenant_id, task_id);
