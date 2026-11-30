-- T-X1-sb: 设备维护 3 表导入 staging（分片合并 / BOM / 校验）
-- 目标 schema: staging（由 T-X0-stage 提供）
-- 旧键 -> UUID 映射表: staging.key_map（由 T-X0-key-map 提供）
-- 本脚本幂等：可重复执行，先清空本批次 staging 分区再装载。

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 前置对象存在性校验（缺失即抛错，避免静默半装载）
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('staging.key_map') IS NULL THEN
    RAISE EXCEPTION 'T-X1-sb: missing dependency staging.key_map (T-X0-key-map)';
  END IF;
  IF to_regclass('staging.equipment') IS NULL THEN
    RAISE EXCEPTION 'T-X1-sb: missing dependency staging.equipment (T-X0-stage)';
  END IF;
  IF to_regclass('staging.equipment_shard') IS NULL THEN
    RAISE EXCEPTION 'T-X1-sb: missing dependency staging.equipment_shard (T-X0-stage)';
  END IF;
  IF to_regclass('staging.equipment_bom') IS NULL THEN
    RAISE EXCEPTION 'T-X1-sb: missing dependency staging.equipment_bom (T-X0-stage)';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. 批次控制表（记录本次导入的批次号与行数，供校验比对 manifest）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.sb_import_batch (
  batch_id      text        PRIMARY KEY,
  table_name    text        NOT NULL,
  row_count     bigint      NOT NULL CHECK (row_count >= 0),
  loaded_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 2. 清空本批次目标分区（幂等重跑）
-- ---------------------------------------------------------------------------
DELETE FROM staging.sb_import_batch WHERE batch_id = 'T-X1-sb';
DELETE FROM staging.equipment       WHERE batch_id = 'T-X1-sb';
DELETE FROM staging.equipment_shard WHERE batch_id = 'T-X1-sb';
DELETE FROM staging.equipment_bom   WHERE batch_id = 'T-X1-sb';

-- ---------------------------------------------------------------------------
-- 3. 表一：设备主数据（equipment）—— 旧键经 key_map 解析为 UUID
--    源：staging.sb_src_equipment（上游抽取落地表）
-- ---------------------------------------------------------------------------
INSERT INTO staging.equipment (
  equipment_id, legacy_key, equipment_code, equipment_name,
  equipment_type, location_code, status, batch_id, loaded_at
)
SELECT
  COALESCE(km.new_id, gen_random_uuid())      AS equipment_id,
  src.legacy_key                              AS legacy_key,
  src.equipment_code                          AS equipment_code,
  src.equipment_name                          AS equipment_name,
  src.equipment_type                          AS equipment_type,
  src.location_code                           AS location_code,
  CASE
    WHEN src.status IN ('ACTIVE', 'IDLE', 'MAINT', 'SCRAP') THEN src.status
    ELSE 'IDLE'
  END                                         AS status,
  'T-X1-sb'                                   AS batch_id,
  now()                                       AS loaded_at
FROM staging.sb_src_equipment src
LEFT JOIN staging.key_map km
  ON km.entity = 'equipment' AND km.old_key = src.legacy_key
WHERE src.legacy_key IS NOT NULL
  AND src.equipment_code IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. 表二：设备分片合并（equipment_shard）
--    同一 equipment_code 的多条分片按 shard_no 合并为一条，取最新 revision
-- ---------------------------------------------------------------------------
INSERT INTO staging.equipment_shard (
  shard_id, equipment_id, equipment_code, shard_no,
  merged_revision, shard_count, payload, batch_id, loaded_at
)
WITH ranked AS (
  SELECT
    s.legacy_key,
    s.equipment_code,
    s.shard_no,
    s.revision,
    s.payload,
    ROW_NUMBER() OVER (
      PARTITION BY s.equipment_code, s.shard_no
      ORDER BY s.revision DESC, s.legacy_key DESC
    ) AS rn,
    COUNT(*) OVER (PARTITION BY s.equipment_code) AS shard_count
  FROM staging.sb_src_equipment_shard s
  WHERE s.equipment_code IS NOT NULL
    AND s.shard_no IS NOT NULL
)
SELECT
  COALESCE(km.new_id, gen_random_uuid()) AS shard_id,
  eq.equipment_id                        AS equipment_id,
  r.equipment_code                       AS equipment_code,
  r.shard_no                             AS shard_no,
  r.revision                             AS merged_revision,
  r.shard_count                          AS shard_count,
  r.payload                              AS payload,
  'T-X1-sb'                              AS batch_id,
  now()                                  AS loaded_at
FROM ranked r
LEFT JOIN staging.key_map km
  ON km.entity = 'equipment_shard' AND km.old_key = r.legacy_key
LEFT JOIN staging.equipment eq
  ON eq.batch_id = 'T-X1-sb' AND eq.equipment_code = r.equipment_code
WHERE r.rn = 1;

-- ---------------------------------------------------------------------------
-- 5. 表三：设备 BOM（equipment_bom）—— 父子件均需解析 UUID
-- ---------------------------------------------------------------------------
INSERT INTO staging.equipment_bom (
  bom_id, parent_equipment_id, child_equipment_id,
  parent_code, child_code, qty, unit, batch_id, loaded_at
)
SELECT
  COALESCE(km.new_id, gen_random_uuid()) AS bom_id,
  pe.equipment_id                        AS parent_equipment_id,
  ce.equipment_id                        AS child_equipment_id,
  b.parent_code                          AS parent_code,
  b.child_code                           AS child_code,
  b.qty                                  AS qty,
  COALESCE(b.unit, 'PCS')                AS unit,
  'T-X1-sb'                              AS batch_id,
  now()                                  AS loaded_at
FROM staging.sb_src_equipment_bom b
LEFT JOIN staging.key_map km
  ON km.entity = 'equipment_bom' AND km.old_key = b.legacy_key
LEFT JOIN staging.equipment pe
  ON pe.batch_id = 'T-X1-sb' AND pe.equipment_code = b.parent_code
LEFT JOIN staging.equipment ce
  ON ce.batch_id = 'T-X1-sb' AND ce.equipment_code = b.child_code
WHERE b.parent_code IS NOT NULL
  AND b.child_code IS NOT NULL
  AND b.qty > 0;

-- ---------------------------------------------------------------------------
-- 6. 记录行数（供 manifest 校验比对）
-- ---------------------------------------------------------------------------
INSERT INTO staging.sb_import_batch (batch_id, table_name, row_count)
SELECT 'T-X1-sb', 'equipment',       COUNT(*) FROM staging.equipment       WHERE batch_id = 'T-X1-sb'
UNION ALL
SELECT 'T-X1-sb', 'equipment_shard', COUNT(*) FROM staging.equipment_shard WHERE batch_id = 'T-X1-sb'
UNION ALL
SELECT 'T-X1-sb', 'equipment_bom',   COUNT(*) FROM staging.equipment_bom   WHERE batch_id = 'T-X1-sb';

-- ---------------------------------------------------------------------------
-- 7. 校验：三表行数必须与 manifest 声明一致（不一致则整体回滚）
--    manifest 行数：equipment=6, equipment_shard=4, equipment_bom=5
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_equipment bigint;
  v_shard     bigint;
  v_bom       bigint;
BEGIN
  SELECT row_count INTO v_equipment FROM staging.sb_import_batch WHERE batch_id = 'T-X1-sb' AND table_name = 'equipment';
  SELECT row_count INTO v_shard     FROM staging.sb_import_batch WHERE batch_id = 'T-X1-sb' AND table_name = 'equipment_shard';
  SELECT row_count INTO v_bom       FROM staging.sb_import_batch WHERE batch_id = 'T-X1-sb' AND table_name = 'equipment_bom';

  IF v_equipment IS DISTINCT FROM 6 THEN
    RAISE EXCEPTION 'T-X1-sb: equipment row_count mismatch, expected 6 got %', v_equipment;
  END IF;
  IF v_shard IS DISTINCT FROM 4 THEN
    RAISE EXCEPTION 'T-X1-sb: equipment_shard row_count mismatch, expected 4 got %', v_shard;
  END IF;
  IF v_bom IS DISTINCT FROM 5 THEN
    RAISE EXCEPTION 'T-X1-sb: equipment_bom row_count mismatch, expected 5 got %', v_bom;
  END IF;
END $$;

COMMIT;
