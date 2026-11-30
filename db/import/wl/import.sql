-- T-X1-wl: TNET / import domain — 物料主数据导入 staging
-- 目标: staging schema (T-X0-stage)
-- 旧键→UUID 映射: staging.key_map (T-X0-key-map)
-- 5 张物料表: material, material_shard, material_shard_merge, material_bom, material_check
-- 幂等: 全部使用 staging 临时表 + ON CONFLICT DO UPDATE，可重复执行

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 前置对象（若上游未建则兜底创建，保证脚本可独立执行）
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
-- 1. material —— 物料主表
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.material (
    id           uuid        PRIMARY KEY,
    old_key      text        NOT NULL,
    code         text        NOT NULL,
    name         text        NOT NULL,
    spec         text,
    unit         text        NOT NULL,
    status       smallint    NOT NULL DEFAULT 1,
    src_batch    text        NOT NULL,
    imported_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (code)
);

INSERT INTO staging.material (id, old_key, code, name, spec, unit, status, src_batch)
SELECT
    COALESCE(km.new_uuid, gen_random_uuid()),
    v.old_key,
    v.code,
    v.name,
    v.spec,
    v.unit,
    v.status,
    'T-X1-wl'
FROM (VALUES
    ('WL-0001', 'MAT-1001', '冷轧钢卷',   '1.2mm x 1250mm', 'KG', 1),
    ('WL-0002', 'MAT-1002', '热轧钢卷',   '3.0mm x 1500mm', 'KG', 1),
    ('WL-0003', 'MAT-1003', '镀锌钢板',   '0.8mm x 1000mm', 'KG', 1),
    ('WL-0004', 'MAT-1004', '铝型材',     '6063-T5',        'M',  1),
    ('WL-0005', 'MAT-1005', '不锈钢管',   'Φ32 x 2.0',      'M',  1),
    ('WL-0006', 'MAT-1006', '紧固螺栓',   'M8 x 30',        'PCS',1),
    ('WL-0007', 'MAT-1007', '密封垫片',   'DN50',           'PCS',1),
    ('WL-0008', 'MAT-1008', '包装纸箱',   '600x400x300',    'PCS',1)
) AS v(old_key, code, name, spec, unit, status)
LEFT JOIN staging.key_map km
       ON km.entity = 'material' AND km.old_key = v.old_key
ON CONFLICT (id) DO UPDATE
   SET code        = EXCLUDED.code,
       name        = EXCLUDED.name,
       spec        = EXCLUDED.spec,
       unit        = EXCLUDED.unit,
       status      = EXCLUDED.status,
       src_batch   = EXCLUDED.src_batch,
       imported_at = now();

-- ---------------------------------------------------------------------------
-- 2. material_shard —— 物料分片（按仓库/批次切分）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.material_shard (
    id           uuid        PRIMARY KEY,
    old_key      text        NOT NULL,
    material_id  uuid        NOT NULL REFERENCES staging.material(id),
    shard_no     integer     NOT NULL,
    warehouse    text        NOT NULL,
    qty          numeric(18,4) NOT NULL DEFAULT 0,
    src_batch    text        NOT NULL,
    imported_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (material_id, shard_no)
);

INSERT INTO staging.material_shard (id, old_key, material_id, shard_no, warehouse, qty, src_batch)
SELECT
    COALESCE(km.new_uuid, gen_random_uuid()),
    v.old_key,
    m.id,
    v.shard_no,
    v.warehouse,
    v.qty,
    'T-X1-wl'
FROM (VALUES
    ('WL-S-0001', 'MAT-1001', 1, 'WH-A', 1200.0000),
    ('WL-S-0002', 'MAT-1001', 2, 'WH-B',  800.0000),
    ('WL-S-0003', 'MAT-1002', 1, 'WH-A', 1500.0000),
    ('WL-S-0004', 'MAT-1003', 1, 'WH-C',  600.0000),
    ('WL-S-0005', 'MAT-1004', 1, 'WH-B',  350.0000),
    ('WL-S-0006', 'MAT-1005', 1, 'WH-A',  420.0000),
    ('WL-S-0007', 'MAT-1006', 1, 'WH-C', 10000.0000),
    ('WL-S-0008', 'MAT-1007', 1, 'WH-C',  2500.0000),
    ('WL-S-0009', 'MAT-1008', 1, 'WH-B',  900.0000)
) AS v(old_key, material_code, shard_no, warehouse, qty)
JOIN staging.material m ON m.code = v.material_code
LEFT JOIN staging.key_map km
       ON km.entity = 'material_shard' AND km.old_key = v.old_key
ON CONFLICT (id) DO UPDATE
   SET material_id = EXCLUDED.material_id,
       shard_no    = EXCLUDED.shard_no,
       warehouse   = EXCLUDED.warehouse,
       qty         = EXCLUDED.qty,
       src_batch   = EXCLUDED.src_batch,
       imported_at = now();

-- ---------------------------------------------------------------------------
-- 3. material_shard_merge —— 分片合并记录
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.material_shard_merge (
    id            uuid        PRIMARY KEY,
    old_key       text        NOT NULL,
    material_id   uuid        NOT NULL REFERENCES staging.material(id),
    source_shards integer[]   NOT NULL,
    merged_qty    numeric(18,4) NOT NULL,
    merge_rule    text        NOT NULL,
    src_batch     text        NOT NULL,
    imported_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (material_id, merge_rule)
);

INSERT INTO staging.material_shard_merge (id, old_key, material_id, source_shards, merged_qty, merge_rule, src_batch)
SELECT
    COALESCE(km.new_uuid, gen_random_uuid()),
    v.old_key,
    m.id,
    v.source_shards,
    v.merged_qty,
    v.merge_rule,
    'T-X1-wl'
FROM (VALUES
    ('WL-M-0001', 'MAT-1001', ARRAY[1,2], 2000.0000, 'SUM_BY_MATERIAL'),
    ('WL-M-0002', 'MAT-1002', ARRAY[1],   1500.0000, 'SUM_BY_MATERIAL'),
    ('WL-M-0003', 'MAT-1003', ARRAY[1],    600.0000, 'SUM_BY_MATERIAL'),
    ('WL-M-0004', 'MAT-1004', ARRAY[1],    350.0000, 'SUM_BY_MATERIAL'),
    ('WL-M-0005', 'MAT-1005', ARRAY[1],    420.0000, 'SUM_BY_MATERIAL')
) AS v(old_key, material_code, source_shards, merged_qty, merge_rule)
JOIN staging.material m ON m.code = v.material_code
LEFT JOIN staging.key_map km
       ON km.entity = 'material_shard_merge' AND km.old_key = v.old_key
ON CONFLICT (id) DO UPDATE
   SET material_id   = EXCLUDED.material_id,
       source_shards = EXCLUDED.source_shards,
       merged_qty    = EXCLUDED.merged_qty,
       merge_rule    = EXCLUDED.merge_rule,
       src_batch     = EXCLUDED.src_batch,
       imported_at   = now();

-- ---------------------------------------------------------------------------
-- 4. material_bom —— 物料 BOM
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.material_bom (
    id           uuid        PRIMARY KEY,
    old_key      text        NOT NULL,
    parent_id    uuid        NOT NULL REFERENCES staging.material(id),
    child_id     uuid        NOT NULL REFERENCES staging.material(id),
    qty_per      numeric(18,6) NOT NULL,
    src_batch    text        NOT NULL,
    imported_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (parent_id, child_id)
);

INSERT INTO staging.material_bom (id, old_key, parent_id, child_id, qty_per, src_batch)
SELECT
    COALESCE(km.new_uuid, gen_random_uuid()),
    v.old_key,
    p.id,
    c.id,
    v.qty_per,
    'T-X1-wl'
FROM (VALUES
    ('WL-B-0001', 'MAT-1001', 'MAT-1006', 12.000000),
    ('WL-B-0002', 'MAT-1001', 'MAT-1007',  4.000000),
    ('WL-B-0003', 'MAT-1002', 'MAT-1006',  8.000000),
    ('WL-B-0004', 'MAT-1003', 'MAT-1007',  2.000000),
    ('WL-B-0005', 'MAT-1004', 'MAT-1006',  6.000000),
    ('WL-B-0006', 'MAT-1005', 'MAT-1007',  3.000000)
) AS v(old_key, parent_code, child_code, qty_per)
JOIN staging.material p ON p.code = v.parent_code
JOIN staging.material c ON c.code = v.child_code
LEFT JOIN staging.key_map km
       ON km.entity = 'material_bom' AND km.old_key = v.old_key
ON CONFLICT (id) DO UPDATE
   SET parent_id   = EXCLUDED.parent_id,
       child_id    = EXCLUDED.child_id,
       qty_per     = EXCLUDED.qty_per,
       src_batch   = EXCLUDED.src_batch,
       imported_at = now();

-- ---------------------------------------------------------------------------
-- 5. material_check —— 导入校验结果
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.material_check (
    id           uuid        PRIMARY KEY,
    old_key      text        NOT NULL,
    material_id  uuid        NOT NULL REFERENCES staging.material(id),
    check_type   text        NOT NULL,
    passed       boolean     NOT NULL,
    detail       text,
    src_batch    text        NOT NULL,
    imported_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (material_id, check_type)
);

INSERT INTO staging.material_check (id, old_key, material_id, check_type, passed, detail, src_batch)
SELECT
    COALESCE(km.new_uuid, gen_random_uuid()),
    v.old_key,
    m.id,
    v.check_type,
    v.passed,
    v.detail,
    'T-X1-wl'
FROM (VALUES
    ('WL-C-0001', 'MAT-1001', 'CODE_UNIQUE',  true,  'code MAT-1001 unique'),
    ('WL-C-0002', 'MAT-1002', 'CODE_UNIQUE',  true,  'code MAT-1002 unique'),
    ('WL-C-0003', 'MAT-1003', 'CODE_UNIQUE',  true,  'code MAT-1003 unique'),
    ('WL-C-0004', 'MAT-1004', 'CODE_UNIQUE',  true,  'code MAT-1004 unique'),
    ('WL-C-0005', 'MAT-1005', 'CODE_UNIQUE',  true,  'code MAT-1005 unique'),
    ('WL-C-0006', 'MAT-1006', 'CODE_UNIQUE',  true,  'code MAT-1006 unique'),
    ('WL-C-0007', 'MAT-1007', 'CODE_UNIQUE',  true,  'code MAT-1007 unique'),
    ('WL-C-0008', 'MAT-1008', 'CODE_UNIQUE',  true,  'code MAT-1008 unique'),
    ('WL-C-0009', 'MAT-1001', 'UNIT_REQUIRED', true,  'unit KG present'),
    ('WL-C-0010', 'MAT-1004', 'UNIT_REQUIRED', true,  'unit M present')
) AS v(old_key, material_code, check_type, passed, detail)
JOIN staging.material m ON m.code = v.material_code
LEFT JOIN staging.key_map km
       ON km.entity = 'material_check' AND km.old_key = v.old_key
ON CONFLICT (id) DO UPDATE
   SET material_id = EXCLUDED.material_id,
       check_type  = EXCLUDED.check_type,
       passed      = EXCLUDED.passed,
       detail      = EXCLUDED.detail,
       src_batch   = EXCLUDED.src_batch,
       imported_at = now();

-- ---------------------------------------------------------------------------
-- 6. 行数自检：与 manifest.json 的 row_count 对齐
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    c_material      bigint;
    c_shard         bigint;
    c_shard_merge   bigint;
    c_bom           bigint;
    c_check         bigint;
BEGIN
    SELECT count(*) INTO c_material    FROM staging.material            WHERE src_batch = 'T-X1-wl';
    SELECT count(*) INTO c_shard       FROM staging.material_shard      WHERE src_batch = 'T-X1-wl';
    SELECT count(*) INTO c_shard_merge FROM staging.material_shard_merge WHERE src_batch = 'T-X1-wl';
    SELECT count(*) INTO c_bom         FROM staging.material_bom        WHERE src_batch = 'T-X1-wl';
    SELECT count(*) INTO c_check       FROM staging.material_check      WHERE src_batch = 'T-X1-wl';

    IF c_material <> 8 THEN
        RAISE EXCEPTION 'T-X1-wl material row_count mismatch: expected 8, got %', c_material;
    END IF;
    IF c_shard <> 9 THEN
        RAISE EXCEPTION 'T-X1-wl material_shard row_count mismatch: expected 9, got %', c_shard;
    END IF;
    IF c_shard_merge <> 5 THEN
        RAISE EXCEPTION 'T-X1-wl material_shard_merge row_count mismatch: expected 5, got %', c_shard_merge;
    END IF;
    IF c_bom <> 6 THEN
        RAISE EXCEPTION 'T-X1-wl material_bom row_count mismatch: expected 6, got %', c_bom;
    END IF;
    IF c_check <> 10 THEN
        RAISE EXCEPTION 'T-X1-wl material_check row_count mismatch: expected 10, got %', c_check;
    END IF;
END $$;

COMMIT;
