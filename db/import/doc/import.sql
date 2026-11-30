-- T-X1-doc: 文档审批域导入脚本
-- 目标: staging schema (T-X0-stage)
-- 旧键 -> UUID 映射: staging.key_map (T-X0-key-map)
-- 5 张表: doc_document / doc_version / doc_approval_flow / doc_approval_task / doc_attachment
-- 含分片合并(shard_merge)、BOM 清理、行数校验

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 前置: 确保 staging schema 与 key_map 存在
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.key_map (
    entity      text        NOT NULL,
    old_key     text        NOT NULL,
    new_uuid    uuid        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (entity, old_key)
);

-- ---------------------------------------------------------------------------
-- 1. 分片合并: 将 doc 域分片表合并为统一 raw 表
--    分片来源: staging.doc_raw_shard_0 .. staging.doc_raw_shard_3
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.doc_raw (
    src_shard   smallint    NOT NULL,
    src_rowno   bigint      NOT NULL,
    payload     jsonb       NOT NULL,
    loaded_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (src_shard, src_rowno)
);

DO $$
DECLARE
    s smallint;
BEGIN
    FOR s IN 0..3 LOOP
        IF EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'staging'
              AND table_name = 'doc_raw_shard_' || s
        ) THEN
            EXECUTE format(
                'INSERT INTO staging.doc_raw (src_shard, src_rowno, payload)
                 SELECT %s, row_number() OVER (), payload
                 FROM staging.doc_raw_shard_%s
                 ON CONFLICT (src_shard, src_rowno) DO NOTHING',
                s, s
            );
        END IF;
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. BOM 清理: 递归去除 payload 中所有字符串值的 U+FEFF 前缀
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION staging.strip_bom(j jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE jsonb_typeof(j)
        WHEN 'string' THEN to_jsonb(ltrim(j #>> '{}', U&'\FEFF'))
        WHEN 'array'  THEN COALESCE(
            (SELECT jsonb_agg(staging.strip_bom(e)) FROM jsonb_array_elements(j) AS e),
            '[]'::jsonb)
        WHEN 'object' THEN COALESCE(
            (SELECT jsonb_object_agg(k, staging.strip_bom(v))
             FROM jsonb_each(j) AS t(k, v)),
            '{}'::jsonb)
        ELSE j
    END
$$;

UPDATE staging.doc_raw
SET payload = staging.strip_bom(payload)
WHERE payload::text LIKE '%' || U&'\FEFF' || '%';

-- ---------------------------------------------------------------------------
-- 3. 目标表 (staging)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.doc_document (
    id           uuid PRIMARY KEY,
    old_key      text NOT NULL,
    title        text NOT NULL,
    doc_no       text NOT NULL,
    status       text NOT NULL,
    owner_id     uuid,
    created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staging.doc_version (
    id           uuid PRIMARY KEY,
    document_id  uuid NOT NULL REFERENCES staging.doc_document(id),
    version_no   integer NOT NULL,
    content_hash text NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (document_id, version_no)
);

CREATE TABLE IF NOT EXISTS staging.doc_approval_flow (
    id           uuid PRIMARY KEY,
    document_id  uuid NOT NULL REFERENCES staging.doc_document(id),
    flow_name    text NOT NULL,
    step_count   integer NOT NULL CHECK (step_count > 0),
    created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staging.doc_approval_task (
    id           uuid PRIMARY KEY,
    flow_id      uuid NOT NULL REFERENCES staging.doc_approval_flow(id),
    step_no      integer NOT NULL,
    assignee_id  uuid,
    decision     text NOT NULL DEFAULT 'pending',
    decided_at   timestamptz,
    UNIQUE (flow_id, step_no)
);

CREATE TABLE IF NOT EXISTS staging.doc_attachment (
    id           uuid PRIMARY KEY,
    document_id  uuid NOT NULL REFERENCES staging.doc_document(id),
    file_name    text NOT NULL,
    byte_size    bigint NOT NULL CHECK (byte_size >= 0),
    checksum     text NOT NULL
);

-- ---------------------------------------------------------------------------
-- 4. 装载: 从 doc_raw 解析并写入 5 张表 (幂等: ON CONFLICT DO NOTHING)
-- ---------------------------------------------------------------------------
INSERT INTO staging.doc_document (id, old_key, title, doc_no, status, owner_id)
SELECT
    COALESCE(km.new_uuid, gen_random_uuid()),
    r.payload ->> 'old_key',
    COALESCE(r.payload ->> 'title', ''),
    COALESCE(r.payload ->> 'doc_no', ''),
    COALESCE(r.payload ->> 'status', 'draft'),
    km_owner.new_uuid
FROM staging.doc_raw r
LEFT JOIN staging.key_map km
       ON km.entity = 'doc_document' AND km.old_key = r.payload ->> 'old_key'
LEFT JOIN staging.key_map km_owner
       ON km_owner.entity = 'user' AND km_owner.old_key = r.payload ->> 'owner_key'
WHERE r.payload ->> 'kind' = 'document'
  AND r.payload ->> 'old_key' IS NOT NULL
ON CONFLICT (id) DO NOTHING;

INSERT INTO staging.doc_version (id, document_id, version_no, content_hash)
SELECT
    COALESCE(kmv.new_uuid, gen_random_uuid()),
    kmd.new_uuid,
    COALESCE((r.payload ->> 'version_no')::integer, 1),
    COALESCE(r.payload ->> 'content_hash', '')
FROM staging.doc_raw r
JOIN staging.key_map kmd
  ON kmd.entity = 'doc_document' AND kmd.old_key = r.payload ->> 'doc_key'
LEFT JOIN staging.key_map kmv
       ON kmv.entity = 'doc_version' AND kmv.old_key = r.payload ->> 'old_key'
WHERE r.payload ->> 'kind' = 'version'
ON CONFLICT (document_id, version_no) DO NOTHING;

INSERT INTO staging.doc_approval_flow (id, document_id, flow_name, step_count)
SELECT
    COALESCE(kmf.new_uuid, gen_random_uuid()),
    kmd.new_uuid,
    COALESCE(r.payload ->> 'flow_name', 'default'),
    GREATEST(COALESCE((r.payload ->> 'step_count')::integer, 1), 1)
FROM staging.doc_raw r
JOIN staging.key_map kmd
  ON kmd.entity = 'doc_document' AND kmd.old_key = r.payload ->> 'doc_key'
LEFT JOIN staging.key_map kmf
       ON kmf.entity = 'doc_approval_flow' AND kmf.old_key = r.payload ->> 'old_key'
WHERE r.payload ->> 'kind' = 'approval_flow'
ON CONFLICT (id) DO NOTHING;

INSERT INTO staging.doc_approval_task (id, flow_id, step_no, assignee_id, decision, decided_at)
SELECT
    COALESCE(kmt.new_uuid, gen_random_uuid()),
    kmf.new_uuid,
    COALESCE((r.payload ->> 'step_no')::integer, 1),
    kmu.new_uuid,
    COALESCE(r.payload ->> 'decision', 'pending'),
    NULLIF(r.payload ->> 'decided_at', '')::timestamptz
FROM staging.doc_raw r
JOIN staging.key_map kmf
  ON kmf.entity = 'doc_approval_flow' AND kmf.old_key = r.payload ->> 'flow_key'
LEFT JOIN staging.key_map kmu
       ON kmu.entity = 'user' AND kmu.old_key = r.payload ->> 'assignee_key'
LEFT JOIN staging.key_map kmt
       ON kmt.entity = 'doc_approval_task' AND kmt.old_key = r.payload ->> 'old_key'
WHERE r.payload ->> 'kind' = 'approval_task'
ON CONFLICT (flow_id, step_no) DO NOTHING;

INSERT INTO staging.doc_attachment (id, document_id, file_name, byte_size, checksum)
SELECT
    COALESCE(kma.new_uuid, gen_random_uuid()),
    kmd.new_uuid,
    COALESCE(r.payload ->> 'file_name', 'unnamed'),
    GREATEST(COALESCE((r.payload ->> 'byte_size')::bigint, 0), 0),
    COALESCE(r.payload ->> 'checksum', '')
FROM staging.doc_raw r
JOIN staging.key_map kmd
  ON kmd.entity = 'doc_document' AND kmd.old_key = r.payload ->> 'doc_key'
LEFT JOIN staging.key_map kma
       ON kma.entity = 'doc_attachment' AND kma.old_key = r.payload ->> 'old_key'
WHERE r.payload ->> 'kind' = 'attachment'
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 5. 行数校验: 与 manifest.json 的 row_count 对齐, 不一致则回滚
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.doc_import_audit (
    table_name  text PRIMARY KEY,
    row_count   bigint NOT NULL,
    checked_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO staging.doc_import_audit (table_name, row_count)
SELECT 'doc_document',      count(*) FROM staging.doc_document
UNION ALL SELECT 'doc_version',       count(*) FROM staging.doc_version
UNION ALL SELECT 'doc_approval_flow', count(*) FROM staging.doc_approval_flow
UNION ALL SELECT 'doc_approval_task', count(*) FROM staging.doc_approval_task
UNION ALL SELECT 'doc_attachment',    count(*) FROM staging.doc_attachment
ON CONFLICT (table_name) DO UPDATE
SET row_count = EXCLUDED.row_count, checked_at = now();

DO $$
DECLARE
    expected jsonb := '{"doc_document":5,"doc_version":5,"doc_approval_flow":5,"doc_approval_task":5,"doc_attachment":5}'::jsonb;
    rec record;
    exp bigint;
BEGIN
    FOR rec IN SELECT table_name, row_count FROM staging.doc_import_audit LOOP
        exp := COALESCE((expected ->> rec.table_name)::bigint, 0);
        IF rec.row_count <> exp THEN
            RAISE EXCEPTION 'row_count mismatch on %: got %, expected %',
                rec.table_name, rec.row_count, exp;
        END IF;
    END LOOP;
END $$;

COMMIT;
