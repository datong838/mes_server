-- B01（Q2 T1）：协同任务事件薄表
--
-- 为什么单独建表：
--   collaborationTask（records_data kind）原来只有 title/fromRole/toRole/note，
--   PATCH 的 history 只是 doc 里截 30 条的数组——状态迁移留痕要靠它做证据会丢掉历史。
--   事件薄表只追加、不改写：每次状态迁移（创建 / 认领 claim / 承接 accept / 状态变更）
--   写 1 行，并带 command_receipt 回执 id，证据链可逐行追溯。
--
-- 口径：
--   · task_id 用 text：records_data 主键 key 是 text（如 COL-… / idem:…），不是 uuid；
--   · sequence_no 单调递增，唯一约束 (tenant_id, task_id, sequence_no)；
--   · from_status 可空：创建事件没有前序状态（null → pending）；
--   · actor 记录真实员工 id（text），receipt_id 指向 command_receipt.id；
--   · occurred_at 由服务端写入，不用客户端时间。
--
-- 幂等：全部 if not exists，可重复执行。

create table if not exists collaboration_event (
    id            uuid primary key default gen_random_uuid(),
    tenant_id     uuid not null,
    task_id       text not null,
    sequence_no   bigint not null check (sequence_no > 0),
    from_status   text,
    to_status     text not null,
    actor         text not null,
    command_code  varchar(128) not null,
    receipt_id    uuid,
    occurred_at   timestamptz not null default now(),
    constraint collaboration_event_tenant_task_seq_uq unique (tenant_id, task_id, sequence_no)
);

create index if not exists collaboration_event_task_idx
    on collaboration_event (tenant_id, task_id, sequence_no);

create index if not exists collaboration_event_receipt_idx
    on collaboration_event (tenant_id, receipt_id);
