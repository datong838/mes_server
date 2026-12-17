-- B06（N13 来源落库与读取链路）：生产来源草稿 / 独立批准 / 整单发布落库
--
-- 为什么单独建这 5 张表：
--   · 现有正式治理链（domain_draft / approval_command_binding / draft_conversion /
--     order_allocation 等）在生产库全为 0 行，且互相以复合外键成环（见 0005_911_full.sql），
--     视觉阶段无法凭空补正式治理原件；但 N13 要求「落库 ≠ confirmed」必须闭环：
--     服务端要有真实持久化的来源草稿、独立批准、整单发布，供读取端点返回 confirmed。
--   · 命名统一 production_source_*，与正式表 production_source_origin 区分：
--     本组表是「发布流程账本」（草稿/修订/批准/发布/来源映射），
--     发布时同事务尝试把来源行写入正式表 production_source_origin（失败则整体回滚，不半写）。
--
-- 口径：
--   · draft_revision 每修订 1 行，旧修订只读保留；content_digest 为 64 位 hex SHA-256；
--   · approval 绑定到具体 draft_revision_id + draft_version + content_digest，并带有效窗；
--     独立批准由应用层校验「批准人 ≠ 编制人」（同人 400）；
--   · release 以 idempotency_key 幂等（同键重放返回原结果，不重复建工单/来源行）；
--   · release_line 一行 = 一条来源映射（source_origin_id 即正式 production_source_origin.id）；
--   · 全部 if not exists，可重复执行。

create table if not exists production_source_draft (
    id                   uuid primary key,
    tenant_id            uuid not null,
    draft_no             varchar(64) not null,
    state                varchar(24) not null default 'draft'
        check (state in ('draft', 'approved', 'released', 'cancelled')),
    version              bigint not null default 1 check (version > 0),
    current_revision_id  uuid not null,
    created_by           uuid not null,
    created_at           timestamptz not null default now(),
    updated_at           timestamptz not null default now(),
    constraint production_source_draft_tenant_no_uq unique (tenant_id, draft_no)
);

create table if not exists production_source_draft_revision (
    id             uuid primary key,
    tenant_id      uuid not null,
    draft_id       uuid not null,
    revision_no    integer not null check (revision_no > 0),
    body           jsonb not null,
    content_digest varchar(64) not null check (content_digest ~ '^[0-9a-f]{64}$'),
    created_by     uuid not null,
    created_at     timestamptz not null default now(),
    constraint production_source_draft_revision_uq unique (tenant_id, draft_id, revision_no)
);

create table if not exists production_source_approval (
    id                uuid primary key,
    tenant_id         uuid not null,
    draft_id          uuid not null,
    draft_revision_id uuid not null,
    draft_version     bigint not null check (draft_version > 0),
    content_digest    varchar(64) not null check (content_digest ~ '^[0-9a-f]{64}$'),
    approved_by       uuid not null,
    approved_at       timestamptz not null default now(),
    valid_from        timestamptz not null,
    valid_until       timestamptz not null,
    state             varchar(16) not null default 'active'
        check (state in ('active', 'consumed', 'revoked', 'expired')),
    constraint production_source_approval_window_ck check (valid_until > valid_from)
);

create unique index if not exists production_source_approval_active_uq
    on production_source_approval (tenant_id, draft_revision_id)
    where state = 'active';

create index if not exists production_source_approval_draft_idx
    on production_source_approval (tenant_id, draft_id);

create table if not exists production_source_release (
    id                   uuid primary key,
    tenant_id            uuid not null,
    draft_id             uuid not null,
    draft_revision_id    uuid not null,
    approval_id          uuid not null,
    idempotency_key      varchar(128) not null,
    production_order_id  uuid not null,
    order_no             varchar(64) not null,
    receipt_id           uuid not null,
    snapshot_digest      varchar(64) not null check (snapshot_digest ~ '^[0-9a-f]{64}$'),
    snapshot             jsonb not null,
    source_mapping_count integer not null check (source_mapping_count > 0),
    released_at          timestamptz not null default now(),
    created_by           uuid not null,
    constraint production_source_release_idem_uq unique (tenant_id, idempotency_key),
    constraint production_source_release_draft_uq unique (tenant_id, draft_id)
);

create table if not exists production_source_release_line (
    id                   uuid primary key,
    tenant_id            uuid not null,
    release_id           uuid not null,
    line_no              integer not null check (line_no > 0),
    client_line_key      varchar(128) not null,
    source_kind          varchar(16) not null check (source_kind in ('sales_order', 'stock')),
    source_draft_line_id uuid not null,
    source_origin_id     uuid not null,
    sales_order_line_id  uuid,
    order_allocation_id  uuid,
    stock_reason         varchar(2000),
    source_quantity      numeric(20,6) not null check (source_quantity > 0),
    uom_id               uuid not null,
    line_digest          varchar(64) not null check (line_digest ~ '^[0-9a-f]{64}$'),
    constraint production_source_release_line_uq unique (tenant_id, release_id, client_line_key)
);

create index if not exists production_source_release_line_rel_idx
    on production_source_release_line (tenant_id, release_id, line_no);

create index if not exists production_source_release_line_origin_idx
    on production_source_release_line (tenant_id, source_origin_id);
