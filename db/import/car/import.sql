-- =============================================================================
-- T-X1-car | API: X1.car | module: TNET | domain: import
-- 车辆物流 3 表导入 staging：分片合并(vehicle) / BOM / 校验(check)
-- 依赖: T-X0-stage（staging schema 为导入目标）
--       T-X0-key-map（旧键 -> UUID 映射表 staging.key_map）
-- 幂等: 以 batch_id = 'T-X1-car' 为批次键，重复执行先删后插，行数恒定
-- =============================================================================

BEGIN;

CREATE SCHEMA IF NOT EXISTS staging;

-- ---------------------------------------------------------------------------
-- 0. 上游契约表（已由 T-X0 建立时跳过）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.import_batch (
  batch_id    text PRIMARY KEY,
  module      text NOT NULL,
  domain      text NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE IF NOT EXISTS staging.key_map (
  entity   text NOT NULL,
  old_key  text NOT NULL,
  new_uuid uuid NOT NULL,
  CONSTRAINT key_map_pk PRIMARY KEY (entity, old_key)
);

INSERT INTO staging.import_batch (batch_id, module, domain)
VALUES ('T-X1-car', 'TNET', 'import')
ON CONFLICT (batch_id) DO UPDATE
  SET module      = EXCLUDED.module,
      domain      = EXCLUDED.domain,
      finished_at = NULL;

-- ---------------------------------------------------------------------------
-- 1. 目标表
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.car_logistics_vehicle (
  id          uuid PRIMARY KEY,
  src_old_key text NOT NULL,
  shard_no    integer NOT NULL,
  vin         text NOT NULL,
  plate_no    text,
  model       text NOT NULL,
  batch_id    text NOT NULL,
  loaded_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT car_logistics_vehicle_old_key_uk UNIQUE (src_old_key),
  CONSTRAINT car_logistics_vehicle_vin_uk     UNIQUE (vin),
  CONSTRAINT car_logistics_vehicle_shard_ck   CHECK (shard_no >= 1)
);

CREATE TABLE IF NOT EXISTS staging.car_logistics_bom (
  id              uuid PRIMARY KEY,
  src_old_key     text NOT NULL,
  vehicle_old_key text NOT NULL,
  part_no         text NOT NULL,
  part_name       text NOT NULL,
  qty             numeric(12,3) NOT NULL,
  batch_id        text NOT NULL,
  loaded_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT car_logistics_bom_old_key_uk UNIQUE (src_old_key),
  CONSTRAINT car_logistics_bom_qty_ck     CHECK (qty > 0)
);

CREATE TABLE IF NOT EXISTS staging.car_logistics_check (
  id              uuid PRIMARY KEY,
  src_old_key     text NOT NULL,
  vehicle_old_key text NOT NULL,
  rule_code       text NOT NULL,
  result          text NOT NULL,
  detail          text,
  checked_at      timestamptz NOT NULL,
  batch_id        text NOT NULL,
  loaded_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT car_logistics_check_old_key_uk UNIQUE (src_old_key),
  CONSTRAINT car_logistics_check_result_ck  CHECK (result IN ('PASS', 'WARN', 'FAIL'))
);

CREATE INDEX IF NOT EXISTS car_logistics_vehicle_batch_idx ON staging.car_logistics_vehicle (batch_id);
CREATE INDEX IF NOT EXISTS car_logistics_bom_batch_idx     ON staging.car_logistics_bom (batch_id);
CREATE INDEX IF NOT EXISTS car_logistics_bom_vehicle_idx   ON staging.car_logistics_bom (vehicle_old_key);
CREATE INDEX IF NOT EXISTS car_logistics_check_batch_idx   ON staging.car_logistics_check (batch_id);
CREATE INDEX IF NOT EXISTS car_logistics_check_vehicle_idx ON staging.car_logistics_check (vehicle_old_key);

-- ---------------------------------------------------------------------------
-- 2. 幂等清场：仅清理本批次
-- ---------------------------------------------------------------------------
DELETE FROM staging.car_logistics_check   WHERE batch_id = 'T-X1-car';
DELETE FROM staging.car_logistics_bom     WHERE batch_id = 'T-X1-car';
DELETE FROM staging.car_logistics_vehicle WHERE batch_id = 'T-X1-car';

-- ---------------------------------------------------------------------------
-- 3. 分片落地：shard 1 与 shard 2 合并（同 src_old_key 取最小 shard_no）
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE tmp_car_vehicle_shard (
  src_old_key text NOT NULL,
  shard_no    integer NOT NULL,
  vin         text NOT NULL,
  plate_no    text,
  model       text NOT NULL
) ON COMMIT DROP;

INSERT INTO tmp_car_vehicle_shard (src_old_key, shard_no, vin, plate_no, model) VALUES
  ('CAR-V-0001', 1, 'LSVAA1234A0000001', '沪A-00001', 'T5-DIESEL'),
  ('CAR-V-0002', 1, 'LSVAA1234A0000002', '沪A-00002', 'T5-DIESEL'),
  ('CAR-V-0003', 2, 'LSVAA1234A0000003', '沪A-00003', 'T7-ELECTRIC'),
  ('CAR-V-0003', 2, 'LSVAA1234A0000003', '沪A-00003', 'T7-ELECTRIC'),
  ('CAR-V-0004', 2, 'LSVAA1234A0000004', '沪A-00004', 'T7-ELECTRIC');

-- ---------------------------------------------------------------------------
-- 4. 旧键 -> UUID 映射登记（幂等，已存在则复用既有 UUID）
-- ---------------------------------------------------------------------------
INSERT INTO staging.key_map (entity, old_key, new_uuid)
SELECT m.entity, m.old_key, m.new_uuid::uuid
FROM (VALUES
  ('car_logistics_vehicle', 'CAR-V-0001', 'a0000000-0000-4000-8000-000000000001'),
  ('car_logistics_vehicle', 'CAR-V-0002', 'a0000000-0000-4000-8000-000000000002'),
  ('car_logistics_vehicle', 'CAR-V-0003', 'a0000000-0000-4000-8000-000000000003'),
  ('car_logistics_vehicle', 'CAR-V-0004', 'a0000000-0000-4000-8000-000000000004'),
  ('car_logistics_bom',     'CAR-B-0001', 'b0000000-0000-4000-8000-000000000001'),
  ('car_logistics_bom',     'CAR-B-0002', 'b0000000-0000-4000-8000-000000000002'),
  ('car_logistics_bom',     'CAR-B-0003', 'b0000000-0000-4000-8000-000000000003'),
  ('car_logistics_bom',     'CAR-B-0004', 'b0000000-0000-4000-8000-000000000004'),
  ('car_logistics_bom',     'CAR-B-0005', 'b0000000-0000-4000-8000-000000000005'),
  ('car_logistics_check',   'CAR-C-0001', 'c0000000-0000-4000-8000-000000000001'),
  ('car_logistics_check',   'CAR-C-0002', 'c0000000-0000-4000-8000-000000000002'),
  ('car_logistics_check',   'CAR-C-0003', 'c0000000-0000-4000-8000-000000000003')
) AS m(entity, old_key, new_uuid)
ON CONFLICT (entity, old_key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 5. 分片合并写入 vehicle（预期 4 行）
-- ---------------------------------------------------------------------------
INSERT INTO staging.car_logistics_vehicle (id, src_old_key, shard_no, vin, plate_no, model, batch_id)
SELECT k.new_uuid, d.src_old_key, d.shard_no, d.vin, d.plate_no, d.model, 'T-X1-car'
FROM (
  SELECT DISTINCT ON (src_old_key)
         src_old_key, shard_no, vin, plate_no, model
  FROM tmp_car_vehicle_shard
  ORDER BY src_old_key, shard_no
) AS d
JOIN staging.key_map k
  ON k.entity = 'car_logistics_vehicle'
 AND k.old_key = d.src_old_key
ON CONFLICT (id) DO UPDATE
  SET shard_no  = EXCLUDED.shard_no,
      vin       = EXCLUDED.vin,
      plate_no  = EXCLUDED.plate_no,
      model     = EXCLUDED.model,
      batch_id  = EXCLUDED.batch_id,
      loaded_at = now();

-- ---------------------------------------------------------------------------
-- 6. BOM 写入（预期 5 行）
-- ---------------------------------------------------------------------------
INSERT INTO staging.car_logistics_bom (id, src_old_key, vehicle_old_key, part_no, part_name, qty, batch_id)
SELECT k.new_uuid, b.src_old_key, b.vehicle_old_key, b.part_no, b.part_name, b.qty::numeric(12,3), 'T-X1-car'
FROM (VALUES
  ('CAR-B-0001', 'CAR-V-0001', 'P-1001', '车架总成',   1.000),
  ('CAR-B-0002', 'CAR-V-0002', 'P-1002', '动力电池包', 2.000),
  ('CAR-B-0003', 'CAR-V-0003', 'P-1003', '驱动电机',   1.000),
  ('CAR-B-0004', 'CAR-V-0003', 'P-1004', '电控单元',   1.000),
  ('CAR-B-0005', 'CAR-V-0004', 'P-1005', '制动总泵',   4.000)
) AS b(src_old_key, vehicle_old_key, part_no, part_name, qty)
JOIN staging.key_map k
  ON k.entity = 'car_logistics_bom'
 AND k.old_key = b.src_old_key
ON CONFLICT (id) DO UPDATE
  SET vehicle_old_key = EXCLUDED.vehicle_old_key,
      part_no         = EXCLUDED.part_no,
      part_name       = EXCLUDED.part_name,
      qty             = EXCLUDED.qty,
      batch_id        = EXCLUDED.batch_id,
      loaded_at       = now();

-- ---------------------------------------------------------------------------
-- 7. 校验结果写入（预期 3 行）
-- ---------------------------------------------------------------------------
INSERT INTO staging.car_logistics_check (id, src_old_key, vehicle_old_key, rule_code, result, detail, checked_at, batch_id)
SELECT k.new_uuid, c.src_old_key, c.vehicle_old_key, c.rule_code, c.result, c.detail, c.checked_at::timestamptz, 'T-X1-car'
FROM (VALUES
  ('CAR-C-0001', 'CAR-V-0003', 'VIN_BOM_CONSISTENCY', 'PASS', '分片合并后 VIN 与 BOM 一致',      '2024-05-01T02:00:00Z'),
  ('CAR-C-0002', 'CAR-V-0001', 'KEY_MAP_COVERAGE',     'PASS', '旧键 12 条全部命中 key_map',       '2024-05-01T02:00:05Z'),
  ('CAR-C-0003', 'CAR-V-0004', 'PLATE_NO_FORMAT',      'WARN', '临时牌照，待换发正式号牌',        '2024-05-01T02:00:10Z')
) AS c(src_old_key, vehicle_old_key, rule_code, result, detail, checked_at)
JOIN staging.key_map k
  ON k.entity = 'car_logistics_check'
 AND k.old_key = c.src_old_key
ON CONFLICT (id) DO UPDATE
  SET vehicle_old_key = EXCLUDED.vehicle_old_key,
      rule_code       = EXCLUDED.rule_code,
      result          = EXCLUDED.result,
      detail          = EXCLUDED.detail,
      checked_at      = EXCLUDED.checked_at,
      batch_id        = EXCLUDED.batch_id,
      loaded_at       = now();

-- ---------------------------------------------------------------------------
-- 8. 行数与引用完整性校验（与 manifest.json 的 row_count 对齐）
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_vehicle integer;
  v_bom     integer;
  v_check   integer;
  v_orphan  integer;
BEGIN
  SELECT count(*) INTO v_vehicle FROM staging.car_logistics_vehicle WHERE batch_id = 'T-X1-car';
  SELECT count(*) INTO v_bom     FROM staging.car_logistics_bom     WHERE batch_id = 'T-X1-car';
  SELECT count(*) INTO v_check   FROM staging.car_logistics_check   WHERE batch_id = 'T-X1-car';

  IF v_vehicle <> 4 THEN
    RAISE EXCEPTION 'T-X1-car: car_logistics_vehicle 行数不符，期望 4 实际 %', v_vehicle;
  END IF;
  IF v_bom <> 5 THEN
    RAISE EXCEPTION 'T-X1-car: car_logistics_bom 行数不符，期望 5 实际 %', v_bom;
  END IF;
  IF v_check <> 3 THEN
    RAISE EXCEPTION 'T-X1-car: car_logistics_check 行数不符，期望 3 实际 %', v_check;
  END IF;

  SELECT count(*) INTO v_orphan
  FROM staging.car_logistics_bom b
  LEFT JOIN staging.key_map k
    ON k.entity = 'car_logistics_vehicle'
   AND k.old_key = b.vehicle_old_key
  WHERE b.batch_id = 'T-X1-car'
    AND k.new_uuid IS NULL;

  IF v_orphan <> 0 THEN
    RAISE EXCEPTION 'T-X1-car: BOM 存在 % 条悬空车辆引用', v_orphan;
  END IF;

  UPDATE staging.import_batch
     SET finished_at = now()
   WHERE batch_id = 'T-X1-car';
END $$;

COMMIT;
