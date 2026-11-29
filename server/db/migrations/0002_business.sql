-- 0002_business.sql —— 业务数据表（每个分片库执行）
-- 依据：ws/cloud/db/partition/FIELD-CONTRACT.md（164/164 表硬约束，已批准）
--   · 每张表必须同时有 tenant_id（uuid, FK→auth.tenant）与 created_at（timestamptz, 登记时间）
--   · 首期全部 keep_plain（普通表），物理名 _data 后缀，列结构与未来分区父表一致
--   · created_at 由服务端 INSERT 显式赋值，禁止默认值补历史
-- 幂等：可重复执行

BEGIN;

-- ① 通用记录表：43 条里 82.6% 的 repo 方法（find/save/get/put/list/has/insert）落这张
CREATE TABLE IF NOT EXISTS records_data (
    tenant_id  uuid NOT NULL REFERENCES auth.tenant (tenant_id),
    kind       TEXT NOT NULL,
    key        TEXT NOT NULL,
    doc        JSONB NOT NULL,
    version    BIGINT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (tenant_id, kind, key)
);

CREATE INDEX IF NOT EXISTS records_data_kind_idx
    ON records_data (tenant_id, kind);

CREATE INDEX IF NOT EXISTS records_data_created_idx
    ON records_data (tenant_id, created_at);

-- ② outbox：追加型 → composite_pk_with_route_key（未来 month 分区）
CREATE TABLE IF NOT EXISTS outbox_data (
    tenant_id       uuid NOT NULL REFERENCES auth.tenant (tenant_id),
    created_at      TIMESTAMPTZ NOT NULL,
    id              TEXT NOT NULL,
    aggregate_type  TEXT NOT NULL,
    aggregate_id    TEXT NOT NULL,
    event_type      TEXT NOT NULL,
    payload         JSONB NOT NULL,
    status          TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    available_at    TIMESTAMPTZ NOT NULL,
    updated_at      TIMESTAMPTZ NOT NULL,
    published_at    TIMESTAMPTZ,
    last_error      TEXT,
    PRIMARY KEY (tenant_id, created_at, id),
    UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS outbox_ready_idx
    ON outbox_data (status, available_at);

-- ③ 回执：追加型 → composite（未来 month 分区）
CREATE TABLE IF NOT EXISTS receipts_data (
    tenant_id    uuid NOT NULL REFERENCES auth.tenant (tenant_id),
    created_at   TIMESTAMPTZ NOT NULL,
    id           TEXT NOT NULL,
    api_id       TEXT NOT NULL,
    idem_key     TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    status       TEXT NOT NULL,
    body         JSONB,
    PRIMARY KEY (tenant_id, created_at, id)
);

CREATE INDEX IF NOT EXISTS receipts_api_idx
    ON receipts_data (tenant_id, api_id, created_at DESC);

-- ④ 幂等：需跨月唯一 → keep_plain
CREATE TABLE IF NOT EXISTS idempotency_data (
    tenant_id    uuid NOT NULL REFERENCES auth.tenant (tenant_id),
    key          TEXT NOT NULL,
    api_id       TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    status       TEXT NOT NULL,
    result       JSONB,
    error        JSONB,
    receipt_id   TEXT,
    created_at   TIMESTAMPTZ NOT NULL,
    updated_at   TIMESTAMPTZ NOT NULL,
    expires_at   TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (tenant_id, key)
);

COMMIT;
