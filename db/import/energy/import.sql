-- T-X1-energy: 能源计量 4 表导入 staging
-- 依赖: T-X0-stage (staging schema), T-X0-key-map (旧键 -> UUID 映射)
-- 目标: staging.energy_* 四张表，含分片合并、BOM 清洗、行数校验

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 前置：staging schema 与键映射表（由 T-X0 提供，缺失则报错）
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'staging') THEN
    RAISE EXCEPTION 'staging schema missing (T-X0-stage not applied)';
  END IF;
  IF to_regclass('staging.key_map') IS NULL THEN
    RAISE EXCEPTION 'staging.key_map missing (T-X0-key-map not applied)';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. 目标表（幂等建表）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.energy_meter (
  id            uuid PRIMARY KEY,
  legacy_key    text NOT NULL,
  meter_code    text NOT NULL,
  meter_name    text NOT NULL,
  energy_type   text NOT NULL,
  unit          text NOT NULL,
  site_id       uuid,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_energy_meter_legacy_key ON staging.energy_meter (legacy_key);

CREATE TABLE IF NOT EXISTS staging.energy_reading (
  id            uuid PRIMARY KEY,
  legacy_key    text NOT NULL,
  meter_id      uuid NOT NULL,
  reading_at    timestamptz NOT NULL,
  value         numeric(18,4) NOT NULL,
  quality       text NOT NULL DEFAULT 'good',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_energy_reading_legacy_key ON staging.energy_reading (legacy_key);
CREATE INDEX IF NOT EXISTS ix_energy_reading_meter_time ON staging.energy_reading (meter_id, reading_at);

CREATE TABLE IF NOT EXISTS staging.energy_bom (
  id            uuid PRIMARY KEY,
  legacy_key    text NOT NULL,
  parent_id     uuid NOT NULL,
  child_id      uuid NOT NULL,
  qty           numeric(18,6) NOT NULL,
  depth         integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_energy_bom_legacy_key ON staging.energy_bom (legacy_key);
CREATE INDEX IF NOT EXISTS ix_energy_bom_parent ON staging.energy_bom (parent_id);

CREATE TABLE IF NOT EXISTS staging.energy_import_check (
  id            uuid PRIMARY KEY,
  table_name    text NOT NULL,
  expected_rows bigint NOT NULL,
  actual_rows   bigint NOT NULL,
  passed        boolean NOT NULL,
  checked_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_energy_import_check_table ON staging.energy_import_check (table_name);

-- ---------------------------------------------------------------------------
-- 2. 分片合并：把分片暂存表合并进主表（分片表由上游 loader 写入）
--    分片表命名约定: staging.energy_<table>_shard_<n>
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  shard text;
  merged bigint;
BEGIN
  FOREACH t IN ARRAY ARRAY['energy_meter','energy_reading','energy_bom'] LOOP
    FOR shard IN
      SELECT c.relname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'staging'
         AND c.relkind = 'r'
         AND c.relname LIKE 'energy\_%\_shard\_%'
         AND c.relname LIKE 'energy\_' || substr(t, 8) || '\_shard\_%'
       ORDER BY c.relname
    LOOP
      EXECUTE format(
        'INSERT INTO staging.%I SELECT * FROM staging.%I ON CONFLICT (legacy_key) DO NOTHING',
        t, shard
      );
      GET DIAGNOSTICS merged = ROW_COUNT;
      RAISE NOTICE 'merged % rows from % into %', merged, shard, t;
    END LOOP;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 3. 键映射：legacy_key -> UUID（来自 T-X0-key-map）
-- ---------------------------------------------------------------------------
UPDATE staging.energy_meter m
   SET id = k.new_id
  FROM staging.key_map k
 WHERE k.entity = 'energy_meter'
   AND k.legacy_key = m.legacy_key
   AND m.id <> k.new_id;

UPDATE staging.energy_reading r
   SET id = k.new_id
  FROM staging.key_map k
 WHERE k.entity = 'energy_reading'
   AND k.legacy_key = r.legacy_key
   AND r.id <> k.new_id;

UPDATE staging.energy_bom b
   SET id = k.new_id
  FROM staging.key_map k
 WHERE k.entity = 'energy_bom'
   AND k.legacy_key = b.legacy_key
   AND b.id <> k.new_id;

-- 外键列按映射表重写（meter_id / parent_id / child_id）
UPDATE staging.energy_reading r
   SET meter_id = k.new_id
  FROM staging.key_map k
 WHERE k.entity = 'energy_meter'
   AND k.legacy_key = r.meter_id::text;

UPDATE staging.energy_bom b
   SET parent_id = k.new_id
  FROM staging.key_map k
 WHERE k.entity = 'energy_meter'
   AND k.legacy_key = b.parent_id::text;

UPDATE staging.energy_bom b
   SET child_id = k.new_id
  FROM staging.key_map k
 WHERE k.entity = 'energy_meter'
   AND k.legacy_key = b.child_id::text;

-- ---------------------------------------------------------------------------
-- 4. BOM 清洗：去自环、去重、深度重算
-- ---------------------------------------------------------------------------
DELETE FROM staging.energy_bom WHERE parent_id = child_id;

DELETE FROM staging.energy_bom b
 USING staging.energy_bom d
 WHERE b.parent_id = d.parent_id
   AND b.child_id = d.child_id
   AND b.legacy_key > d.legacy_key;

WITH RECURSIVE walk(root_id, node_id, depth) AS (
  SELECT parent_id, child_id, 1
    FROM staging.energy_bom
   WHERE parent_id NOT IN (SELECT child_id FROM staging.energy_bom)
  UNION ALL
  SELECT w.root_id, e.child_id, w.depth + 1
    FROM walk w
    JOIN staging.energy_bom e ON e.parent_id = w.node_id
   WHERE w.depth < 32
)
UPDATE staging.energy_bom b
   SET depth = w.depth
  FROM walk w
 WHERE b.parent_id = w.root_id
   AND b.child_id = w.node_id;

-- ---------------------------------------------------------------------------
-- 5. 行数校验：与 manifest 中 row_count 比对，写入 energy_import_check
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  expected_meter   bigint := 120;
  expected_reading bigint := 4800;
  expected_bom     bigint := 240;
  actual_meter     bigint;
  actual_reading   bigint;
  actual_bom       bigint;
BEGIN
  SELECT count(*) INTO actual_meter   FROM staging.energy_meter;
  SELECT count(*) INTO actual_reading FROM staging.energy_reading;
  SELECT count(*) INTO actual_bom     FROM staging.energy_bom;

  INSERT INTO staging.energy_import_check (id, table_name, expected_rows, actual_rows, passed)
  VALUES
    (gen_random_uuid(), 'energy_meter',   expected_meter,   actual_meter,   expected_meter   = actual_meter),
    (gen_random_uuid(), 'energy_reading', expected_reading, actual_reading, expected_reading = actual_reading),
    (gen_random_uuid(), 'energy_bom',     expected_bom,     actual_bom,     expected_bom     = actual_bom)
  ON CONFLICT (table_name) DO UPDATE
    SET expected_rows = EXCLUDED.expected_rows,
        actual_rows   = EXCLUDED.actual_rows,
        passed        = EXCLUDED.passed,
        checked_at    = now();

  IF actual_meter <> expected_meter
     OR actual_reading <> expected_reading
     OR actual_bom <> expected_bom THEN
    RAISE EXCEPTION 'row_count mismatch: meter %/% reading %/% bom %/%',
      actual_meter, expected_meter, actual_reading, expected_reading, actual_bom, expected_bom;
  END IF;
END $$;

COMMIT;
