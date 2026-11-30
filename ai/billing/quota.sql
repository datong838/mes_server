-- T-I5-billing: quota & usage tables (PostgreSQL, T-S4-pg)
-- Idempotent DDL: safe to re-run.

BEGIN;

CREATE TABLE IF NOT EXISTS ai_quota (
    tenant_id      TEXT        PRIMARY KEY,
    limit_tokens   BIGINT      NOT NULL CHECK (limit_tokens >= 0),
    period_start   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ai_usage (
    id             UUID        PRIMARY KEY,
    tenant_id      TEXT        NOT NULL REFERENCES ai_quota (tenant_id) ON DELETE CASCADE,
    event_id       TEXT        NOT NULL,
    model          TEXT        NOT NULL,
    input_tokens   BIGINT      NOT NULL CHECK (input_tokens >= 0),
    cached_tokens  BIGINT      NOT NULL CHECK (cached_tokens >= 0),
    output_tokens  BIGINT      NOT NULL CHECK (output_tokens >= 0),
    total_tokens   BIGINT      NOT NULL CHECK (total_tokens >= 0),
    occurred_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ai_usage_cached_le_input CHECK (cached_tokens <= input_tokens),
    CONSTRAINT ai_usage_event_unique UNIQUE (tenant_id, event_id)
);

CREATE INDEX IF NOT EXISTS ai_usage_tenant_occurred_idx
    ON ai_usage (tenant_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS ai_usage_model_idx
    ON ai_usage (model);

-- Aggregate view used by the usage recorder to compute quota consumption.
CREATE OR REPLACE VIEW ai_usage_totals AS
SELECT
    tenant_id,
    COALESCE(SUM(total_tokens), 0)::BIGINT AS used_tokens
FROM ai_usage
GROUP BY tenant_id;

COMMIT;
