-- F28 ③：AI 模块配额与用量表（ai_quota/ai_usage，cloud/ai/billing/quota.sql 入库版；
-- 表设计源自 T-I5-billing，本迁移把它落进 server 迁移序列使两库可复现）。
-- tenant_id 用 text（cloud/ai 域既有口径），与主域 uuid 租户用字符串值对应。
create table if not exists ai_quota (
    tenant_id      text primary key,
    limit_tokens   bigint not null check (limit_tokens >= 0),
    period_start   timestamptz not null default now(),
    updated_at     timestamptz not null default now()
);
create table if not exists ai_usage (
    id             uuid primary key,
    tenant_id      text not null references ai_quota (tenant_id) on delete cascade,
    event_id       text not null,
    model          text not null,
    input_tokens   bigint not null check (input_tokens >= 0),
    cached_tokens  bigint not null check (cached_tokens >= 0),
    output_tokens  bigint not null check (output_tokens >= 0),
    total_tokens   bigint not null check (total_tokens >= 0),
    occurred_at    timestamptz not null default now(),
    created_at     timestamptz not null default now(),
    constraint ai_usage_cached_le_input check (cached_tokens <= input_tokens),
    constraint ai_usage_event_unique unique (tenant_id, event_id)
);
create index if not exists ai_usage_tenant_occurred_idx on ai_usage (tenant_id, occurred_at desc);
create index if not exists ai_usage_model_idx on ai_usage (model);
-- 每租户一条配额行（当前 200k tokens；后续管理页面可改）
insert into ai_quota (tenant_id, limit_tokens)
values ('11111111-1111-4111-8111-111111111111', 200000)
on conflict (tenant_id) do nothing;

-- F28 ⑥：AI 采纳动线第一级——留痕表（不碰业务表；跨域写通道发事件等 H6）。
create table if not exists ai_review_decision (
    id           uuid primary key default gen_random_uuid(),
    tenant_id    uuid not null references tenant(id) on update restrict on delete restrict,
    role_id      text not null,
    task_key     text not null,
    decision     text not null check (decision in ('adopt', 'reject')),
    suggestion_digest text not null,
    decided_role text,
    created_at   timestamptz not null default now()
);
create index if not exists idx_ai_decision_task on ai_review_decision (tenant_id, role_id, task_key, created_at desc);
