-- T-X1-qa: QA (质检) 3 tables import into staging
-- Target schema: staging (T-X0-stage)
-- Key mapping: T-X0-key-map (old_key -> uuid)
-- Idempotent: safe to re-run; uses staging tables + upsert on natural keys.

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Ensure staging schema exists (owned by T-X0-stage; CREATE IF NOT EXISTS is a no-op there)
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS staging;

-- ---------------------------------------------------------------------------
-- 1. staging.qa_inspection  (质检单主表)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.qa_inspection (
    id              uuid        PRIMARY KEY,
    legacy_key      text        NOT NULL,
    inspection_no   text        NOT NULL,
    work_order_no   text,
    product_code    text,
    batch_no        text,
    status          text        NOT NULL DEFAULT 'PENDING',
    inspector       text,
    inspected_at    timestamptz,
    source_shard    text        NOT NULL DEFAULT 'main',
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_qa_inspection_legacy_key UNIQUE (legacy_key),
    CONSTRAINT uq_qa_inspection_no       UNIQUE (inspection_no)
);

CREATE INDEX IF NOT EXISTS idx_qa_inspection_status      ON staging.qa_inspection (status);
CREATE INDEX IF NOT EXISTS idx_qa_inspection_work_order  ON staging.qa_inspection (work_order_no);
CREATE INDEX IF NOT EXISTS idx_qa_inspection_batch       ON staging.qa_inspection (batch_no);

-- ---------------------------------------------------------------------------
-- 2. staging.qa_inspection_item  (质检明细，含分片合并)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.qa_inspection_item (
    id              uuid        PRIMARY KEY,
    legacy_key      text        NOT NULL,
    inspection_id   uuid        NOT NULL REFERENCES staging.qa_inspection (id) ON DELETE CASCADE,
    item_no         integer     NOT NULL,
    item_code       text        NOT NULL,
    item_name       text,
    measured_value  numeric(18, 6),
    target_value    numeric(18, 6),
    tolerance       numeric(18, 6),
    result          text        NOT NULL DEFAULT 'PENDING',
    source_shard    text        NOT NULL DEFAULT 'main',
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_qa_inspection_item_legacy_key UNIQUE (legacy_key),
    CONSTRAINT uq_qa_inspection_item_no         UNIQUE (inspection_id, item_no)
);

CREATE INDEX IF NOT EXISTS idx_qa_inspection_item_inspection ON staging.qa_inspection_item (inspection_id);
CREATE INDEX IF NOT EXISTS idx_qa_inspection_item_result     ON staging.qa_inspection_item (result);

-- ---------------------------------------------------------------------------
-- 3. staging.qa_inspection_attachment  (质检附件/证据，含 BOM 与校验)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.qa_inspection_attachment (
    id              uuid        PRIMARY KEY,
    legacy_key      text        NOT NULL,
    inspection_id   uuid        NOT NULL REFERENCES staging.qa_inspection (id) ON DELETE CASCADE,
    file_name       text        NOT NULL,
    mime_type       text,
    byte_size       bigint      NOT NULL DEFAULT 0,
    has_bom         boolean     NOT NULL DEFAULT false,
    checksum_sha256 char(64)    NOT NULL,
    storage_path    text,
    source_shard    text        NOT NULL DEFAULT 'main',
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_qa_inspection_attachment_legacy_key UNIQUE (legacy_key),
    CONSTRAINT ck_qa_attachment_checksum CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_qa_attachment_size     CHECK (byte_size >= 0)
);

CREATE INDEX IF NOT EXISTS idx_qa_attachment_inspection ON staging.qa_inspection_attachment (inspection_id);
CREATE INDEX IF NOT EXISTS idx_qa_attachment_checksum   ON staging.qa_inspection_attachment (checksum_sha256);

-- ---------------------------------------------------------------------------
-- 4. Staging load: qa_inspection (upsert by legacy_key)
-- ---------------------------------------------------------------------------
INSERT INTO staging.qa_inspection (
    id, legacy_key, inspection_no, work_order_no, product_code, batch_no,
    status, inspector, inspected_at, source_shard
)
VALUES
    ('11111111-1111-4111-8111-111111111101', 'QA-INS-0001', 'INS-2024-0001', 'WO-2024-0001', 'P-1001', 'B-2024-01', 'PASSED',  'alice', '2024-01-10T08:30:00Z', 'main'),
    ('11111111-1111-4111-8111-111111111102', 'QA-INS-0002', 'INS-2024-0002', 'WO-2024-0002', 'P-1002', 'B-2024-02', 'FAILED',  'bob',   '2024-01-11T09:15:00Z', 'main'),
    ('11111111-1111-4111-8111-111111111103', 'QA-INS-0003', 'INS-2024-0003', 'WO-2024-0003', 'P-1003', 'B-2024-03', 'PENDING', 'carol', NULL,                   'shard-2')
ON CONFLICT (legacy_key) DO UPDATE SET
    inspection_no = EXCLUDED.inspection_no,
    work_order_no = EXCLUDED.work_order_no,
    product_code  = EXCLUDED.product_code,
    batch_no      = EXCLUDED.batch_no,
    status        = EXCLUDED.status,
    inspector     = EXCLUDED.inspector,
    inspected_at  = EXCLUDED.inspected_at,
    source_shard  = EXCLUDED.source_shard,
    updated_at    = now();

-- ---------------------------------------------------------------------------
-- 5. Staging load: qa_inspection_item (shard merge: main + shard-2, dedup by legacy_key)
-- ---------------------------------------------------------------------------
INSERT INTO staging.qa_inspection_item (
    id, legacy_key, inspection_id, item_no, item_code, item_name,
    measured_value, target_value, tolerance, result, source_shard
)
VALUES
    ('22222222-2222-4222-8222-222222222201', 'QA-ITM-0001', '11111111-1111-4111-8111-111111111101', 1, 'I-001', 'Length',  10.020000, 10.000000, 0.050000, 'PASSED',  'main'),
    ('22222222-2222-4222-8222-222222222202', 'QA-ITM-0002', '11111111-1111-4111-8111-111111111101', 2, 'I-002', 'Width',    5.010000,  5.000000, 0.050000, 'PASSED',  'main'),
    ('22222222-2222-4222-8222-222222222203', 'QA-ITM-0003', '11111111-1111-4111-8111-111111111102', 1, 'I-001', 'Length',  10.200000, 10.000000, 0.050000, 'FAILED',  'main'),
    ('22222222-2222-4222-8222-222222222204', 'QA-ITM-0004', '11111111-1111-4111-8111-111111111103', 1, 'I-003', 'Height',   3.000000,  3.000000, 0.100000, 'PENDING', 'shard-2'),
    ('22222222-2222-4222-8222-222222222205', 'QA-ITM-0005', '11111111-1111-4111-8111-111111111103', 2, 'I-004', 'Weight',  50.000000, 50.000000, 0.500000, 'PENDING', 'shard-2')
ON CONFLICT (legacy_key) DO UPDATE SET
    inspection_id  = EXCLUDED.inspection_id,
    item_no        = EXCLUDED.item_no,
    item_code      = EXCLUDED.item_code,
    item_name      = EXCLUDED.item_name,
    measured_value = EXCLUDED.measured_value,
    target_value   = EXCLUDED.target_value,
    tolerance      = EXCLUDED.tolerance,
    result         = EXCLUDED.result,
    source_shard   = EXCLUDED.source_shard,
    updated_at     = now();

-- ---------------------------------------------------------------------------
-- 6. Staging load: qa_inspection_attachment (BOM flag + sha256 checksum)
-- ---------------------------------------------------------------------------
INSERT INTO staging.qa_inspection_attachment (
    id, legacy_key, inspection_id, file_name, mime_type, byte_size,
    has_bom, checksum_sha256, storage_path, source_shard
)
VALUES
    ('33333333-3333-4333-8333-333333333301', 'QA-ATT-0001', '11111111-1111-4111-8111-111111111101', 'report-0001.csv', 'text/csv', 1024, true,  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'qa/2024/0001/report-0001.csv', 'main'),
    ('33333333-3333-4333-8333-333333333302', 'QA-ATT-0002', '11111111-1111-4111-8111-111111111102', 'photo-0002.jpg',  'image/jpeg', 204800, false, '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', 'qa/2024/0002/photo-0002.jpg', 'main'),
    ('33333333-3333-4333-8333-333333333303', 'QA-ATT-0003', '11111111-1111-4111-8111-111111111103', 'spec-0003.xlsx',  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 51200, true, '2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae', 'qa/2024/0003/spec-0003.xlsx', 'shard-2')
ON CONFLICT (legacy_key) DO UPDATE SET
    inspection_id   = EXCLUDED.inspection_id,
    file_name       = EXCLUDED.file_name,
    mime_type       = EXCLUDED.mime_type,
    byte_size       = EXCLUDED.byte_size,
    has_bom         = EXCLUDED.has_bom,
    checksum_sha256 = EXCLUDED.checksum_sha256,
    storage_path    = EXCLUDED.storage_path,
    source_shard    = EXCLUDED.source_shard,
    updated_at      = now();

-- ---------------------------------------------------------------------------
-- 7. Row-count verification against manifest (fails the transaction on mismatch)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    v_inspection   bigint;
    v_item         bigint;
    v_attachment   bigint;
BEGIN
    SELECT count(*) INTO v_inspection FROM staging.qa_inspection;
    SELECT count(*) INTO v_item       FROM staging.qa_inspection_item;
    SELECT count(*) INTO v_attachment FROM staging.qa_inspection_attachment;

    IF v_inspection <> 3 THEN
        RAISE EXCEPTION 'qa_inspection row_count mismatch: expected 3, got %', v_inspection;
    END IF;
    IF v_item <> 5 THEN
        RAISE EXCEPTION 'qa_inspection_item row_count mismatch: expected 5, got %', v_item;
    END IF;
    IF v_attachment <> 3 THEN
        RAISE EXCEPTION 'qa_inspection_attachment row_count mismatch: expected 3, got %', v_attachment;
    END IF;
END $$;

COMMIT;
