-- gen_stage.sql
-- T-X0-stage: staging schema generation for TNET import pipeline.
-- Target schema name is provided by T-X0-ddl-gen (164 table DDL).
-- This script is idempotent: safe to run repeatedly.

-- ---------------------------------------------------------------------------
-- 1. Create the staging schema if it does not exist.
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS staging;

-- ---------------------------------------------------------------------------
-- 2. Batch registry: one row per import batch.
-- ---------------------------------------------------------------------------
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

CREATE INDEX IF NOT EXISTS idx_import_batch_source
    ON staging.import_batch (source);
CREATE INDEX IF NOT EXISTS idx_import_batch_status
    ON staging.import_batch (status);

-- ---------------------------------------------------------------------------
-- 3. Per-source staging metadata: source name, row count, content hash, batch.
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 4. Generic staging row landing table (raw JSON payload per source row).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.import_row (
    row_id          BIGSERIAL PRIMARY KEY,
    batch_id        BIGINT      NOT NULL
                    REFERENCES staging.import_batch (batch_id) ON DELETE CASCADE,
    source          TEXT        NOT NULL,
    target_table    TEXT        NOT NULL,
    row_no          BIGINT      NOT NULL CHECK (row_no >= 0),
    payload         JSONB       NOT NULL,
    row_hash        TEXT        NOT NULL,
    loaded_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (batch_id, source, target_table, row_no)
);

CREATE INDEX IF NOT EXISTS idx_import_row_batch
    ON staging.import_row (batch_id);
CREATE INDEX IF NOT EXISTS idx_import_row_source
    ON staging.import_row (source);

-- ---------------------------------------------------------------------------
-- 5. Cleanup helper: drop the whole staging schema (used by tests / re-import).
-- ---------------------------------------------------------------------------
-- DROP SCHEMA IF EXISTS staging CASCADE;
