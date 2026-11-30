-- T-X1-produce: 生产完工数据导入 staging
-- 目标 schema: staging (T-X0-stage)
-- 旧键映射: staging.key_map (T-X0-key-map)
-- 4 张表: 分片合并 / BOM / 校验 / 完工主表

BEGIN;

-- 0. 前置: 确保 staging schema 与键映射表存在
CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.key_map (
  entity      text        NOT NULL,
  old_key     text        NOT NULL,
  new_uuid    uuid        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entity, old_key)
);

-- 1. 完工主表 staging.produce_completion
CREATE TABLE IF NOT EXISTS staging.produce_completion (
  id              uuid        PRIMARY KEY,
  old_key         text        NOT NULL,
  work_order_no   text        NOT NULL,
  product_code    text        NOT NULL,
  quantity        numeric(18,4) NOT NULL CHECK (quantity >= 0),
  completed_at    timestamptz NOT NULL,
  batch_no        text,
  source_shard    text        NOT NULL,
  loaded_at       timestamptz NOT NULL DEFAULT now()
);

-- 2. 分片合并表 staging.produce_shard_merge
CREATE TABLE IF NOT EXISTS staging.produce_shard_merge (
  id              uuid        PRIMARY KEY,
  old_key         text        NOT NULL,
  completion_id   uuid        NOT NULL REFERENCES staging.produce_completion(id),
  shard_no        integer     NOT NULL CHECK (shard_no >= 0),
  shard_rows      integer     NOT NULL CHECK (shard_rows >= 0),
  merged_rows     integer     NOT NULL CHECK (merged_rows >= 0),
  merged_at       timestamptz NOT NULL,
  loaded_at       timestamptz NOT NULL DEFAULT now()
);

-- 3. BOM 表 staging.produce_bom
CREATE TABLE IF NOT EXISTS staging.produce_bom (
  id              uuid        PRIMARY KEY,
  old_key         text        NOT NULL,
  completion_id   uuid        NOT NULL REFERENCES staging.produce_completion(id),
  parent_code     text        NOT NULL,
  component_code  text        NOT NULL,
  qty_per         numeric(18,6) NOT NULL CHECK (qty_per > 0),
  level_no        integer     NOT NULL CHECK (level_no >= 1),
  loaded_at       timestamptz NOT NULL DEFAULT now()
);

-- 4. 校验表 staging.produce_check
CREATE TABLE IF NOT EXISTS staging.produce_check (
  id              uuid        PRIMARY KEY,
  old_key         text        NOT NULL,
  completion_id   uuid        NOT NULL REFERENCES staging.produce_completion(id),
  check_code      text        NOT NULL,
  check_result    text        NOT NULL CHECK (check_result IN ('PASS','FAIL','WAIVED')),
  checked_at      timestamptz NOT NULL,
  loaded_at       timestamptz NOT NULL DEFAULT now()
);

-- 索引
CREATE INDEX IF NOT EXISTS idx_produce_completion_wo
  ON staging.produce_completion (work_order_no);
CREATE INDEX IF NOT EXISTS idx_produce_shard_merge_completion
  ON staging.produce_shard_merge (completion_id);
CREATE INDEX IF NOT EXISTS idx_produce_bom_completion
  ON staging.produce_bom (completion_id);
CREATE INDEX IF NOT EXISTS idx_produce_check_completion
  ON staging.produce_check (completion_id);

-- 幂等: 以 old_key 唯一约束保证重复导入不产生重复行
CREATE UNIQUE INDEX IF NOT EXISTS uq_produce_completion_old_key
  ON staging.produce_completion (old_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_produce_shard_merge_old_key
  ON staging.produce_shard_merge (old_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_produce_bom_old_key
  ON staging.produce_bom (old_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_produce_check_old_key
  ON staging.produce_check (old_key);

-- 5. 键映射: 旧键 -> UUID (来自 T-X0-key-map)
INSERT INTO staging.key_map (entity, old_key, new_uuid) VALUES
  ('produce_completion', 'PC-0001', '11111111-1111-4111-8111-111111111111'),
  ('produce_completion', 'PC-0002', '22222222-2222-4222-8222-222222222222'),
  ('produce_shard_merge', 'PSM-0001', '33333333-3333-4333-8333-333333333333'),
  ('produce_shard_merge', 'PSM-0002', '44444444-4444-4444-8444-444444444444'),
  ('produce_bom', 'PB-0001', '55555555-5555-4555-8555-555555555555'),
  ('produce_bom', 'PB-0002', '66666666-6666-4666-8666-666666666666'),
  ('produce_check', 'PK-0001', '77777777-7777-4777-8777-777777777777'),
  ('produce_check', 'PK-0002', '88888888-8888-4888-8888-888888888888')
ON CONFLICT (entity, old_key) DO NOTHING;

-- 6. 完工主表导入 (2 行)
INSERT INTO staging.produce_completion
  (id, old_key, work_order_no, product_code, quantity, completed_at, batch_no, source_shard)
VALUES
  ('11111111-1111-4111-8111-111111111111', 'PC-0001', 'WO-2024-0001', 'FG-A100', 120.0000,
   '2024-05-01T08:00:00Z', 'B-20240501', 'shard-0'),
  ('22222222-2222-4222-8222-222222222222', 'PC-0002', 'WO-2024-0002', 'FG-A200', 80.5000,
   '2024-05-02T09:30:00Z', 'B-20240502', 'shard-1')
ON CONFLICT (old_key) DO NOTHING;

-- 7. 分片合并导入 (2 行)
INSERT INTO staging.produce_shard_merge
  (id, old_key, completion_id, shard_no, shard_rows, merged_rows, merged_at)
VALUES
  ('33333333-3333-4333-8333-333333333333', 'PSM-0001',
   '11111111-1111-4111-8111-111111111111', 0, 60, 120, '2024-05-01T08:05:00Z'),
  ('44444444-4444-4444-8444-444444444444', 'PSM-0002',
   '22222222-2222-4222-8222-222222222222', 1, 40, 80, '2024-05-02T09:35:00Z')
ON CONFLICT (old_key) DO NOTHING;

-- 8. BOM 导入 (2 行)
INSERT INTO staging.produce_bom
  (id, old_key, completion_id, parent_code, component_code, qty_per, level_no)
VALUES
  ('55555555-5555-4555-8555-555555555555', 'PB-0001',
   '11111111-1111-4111-8111-111111111111', 'FG-A100', 'RM-A101', 2.000000, 1),
  ('66666666-6666-4666-8666-666666666666', 'PB-0002',
   '22222222-2222-4222-8222-222222222222', 'FG-A200', 'RM-A201', 1.500000, 1)
ON CONFLICT (old_key) DO NOTHING;

-- 9. 校验导入 (2 行)
INSERT INTO staging.produce_check
  (id, old_key, completion_id, check_code, check_result, checked_at)
VALUES
  ('77777777-7777-4777-8777-777777777777', 'PK-0001',
   '11111111-1111-4111-8111-111111111111', 'QC-DIM', 'PASS', '2024-05-01T08:10:00Z'),
  ('88888888-8888-4888-8888-888888888888', 'PK-0002',
   '22222222-2222-4222-8222-222222222222', 'QC-FUNC', 'WAIVED', '2024-05-02T09:40:00Z')
ON CONFLICT (old_key) DO NOTHING;

-- 10. 行数自检: 与 manifest 中 row_count 一致
DO $$
DECLARE
  c_completion integer;
  c_shard      integer;
  c_bom        integer;
  c_check      integer;
BEGIN
  SELECT count(*) INTO c_completion FROM staging.produce_completion;
  SELECT count(*) INTO c_shard      FROM staging.produce_shard_merge;
  SELECT count(*) INTO c_bom        FROM staging.produce_bom;
  SELECT count(*) INTO c_check      FROM staging.produce_check;

  IF c_completion <> 2 THEN
    RAISE EXCEPTION 'produce_completion row_count mismatch: expected 2, got %', c_completion;
  END IF;
  IF c_shard <> 2 THEN
    RAISE EXCEPTION 'produce_shard_merge row_count mismatch: expected 2, got %', c_shard;
  END IF;
  IF c_bom <> 2 THEN
    RAISE EXCEPTION 'produce_bom row_count mismatch: expected 2, got %', c_bom;
  END IF;
  IF c_check <> 2 THEN
    RAISE EXCEPTION 'produce_check row_count mismatch: expected 2, got %', c_check;
  END IF;
END $$;

COMMIT;
