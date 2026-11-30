-- _meta.sql
-- T-X0-stage: metadata bootstrap for the staging schema.
-- Ensures the staging schema exists and the metadata tables
-- (source / row count / hash / batch) are in place before any load.
-- Idempotent: safe to run repeatedly.

CREATE SCHEMA IF NOT EXISTS staging;

-- Batch registry (source + batch lifecycle).
CREATE TABLE IF NOT EXISTS staging.import_batch (
    batch_id        BIGSERIAL PRIMARY KEY,
    batch_key       TEXT        NOT NULL UNIQUE,
    source          TEXT        NOT NULL,
    target_schema   TEXT        NOT NULL DEFAULT 'staging',
    status          TEXT        NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'running', 'done', 'failed')),
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-source metadata: source, row count, content hash, batch.
CREATE TABLE IF NOT EXISTS staging.import_meta (
    meta_id         BIGSERIAL PRIMARY KEY,
    batch_id        BIGINT      NOT NULL
                    REFERENCES staging.import_batch (batch_id) ON DELETE CASCADE,
    source          TEXT        NOT NULL,
    target_table    TEXT        NOT NULL,
    row_count       BIGINT      NOT NULL DEFAULT 0 CHECK (row_count >= 0),
    content_hash    TEXT        NOT NULL,
    loaded_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (batch_id, source, target_table)
);

CREATE INDEX IF NOT EXISTS idx_import_meta_source
    ON staging.import_meta (source);
CREATE INDEX IF NOT EXISTS idx_import_meta_hash
    ON staging.import_meta (content_hash);

-- Convenience view: latest metadata per source.
CREATE OR REPLACE VIEW staging.v_import_meta_latest AS
SELECT DISTINCT ON (m.source, m.target_table)
    m.meta_id,
    m.batch_id,
    m.source,
    m.target_table,
    m.row_count,
    m.content_hash,
    m.loaded_at
FROM staging.import_meta m
ORDER BY m.source, m.target_table, m.loaded_at DESC;

-- Cleanup helper (commented; uncomment to wipe staging).
-- DROP SCHEMA IF EXISTS staging CASCADE;
