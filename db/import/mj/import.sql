-- T-X1-mj: 模具域 (TNET/import) 导入脚本
-- 目标: staging schema (T-X0-stage), 旧键->UUID 映射 (T-X0-key-map)
-- 4 张表: mold, mold_shard_merge, mold_bom, mold_check

BEGIN;

-- 0. 依赖对象存在性检查 (staging schema 与 key-map 表)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'staging') THEN
    RAISE EXCEPTION 'staging schema 不存在，请先执行 T-X0-stage';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'staging' AND table_name = 'key_map'
  ) THEN
    RAISE EXCEPTION 'staging.key_map 不存在，请先执行 T-X0-key-map';
  END IF;
END $$;

-- 1. 清理本域既有 staging 数据 (幂等重跑)
DELETE FROM staging.mold_check;
DELETE FROM staging.mold_bom;
DELETE FROM staging.mold_shard_merge;
DELETE FROM staging.mold;

-- 2. 模具主表 (mold)
INSERT INTO staging.mold (
  id, legacy_key, mold_no, mold_name, mold_type, spec, tonnage,
  cavity_count, status, owner_dept, created_at, updated_at
)
SELECT
  km.new_id,
  km.legacy_key,
  src.mold_no,
  src.mold_name,
  src.mold_type,
  src.spec,
  src.tonnage,
  src.cavity_count,
  src.status,
  src.owner_dept,
  src.created_at,
  src.updated_at
FROM staging.raw_mold src
JOIN staging.key_map km
  ON km.domain = 'mj'
 AND km.entity = 'mold'
 AND km.legacy_key = src.legacy_key;

-- 3. 分片合并表 (mold_shard_merge)
INSERT INTO staging.mold_shard_merge (
  id, legacy_key, mold_id, shard_no, shard_count, merge_strategy,
  merged_at, source_shards, status
)
SELECT
  km.new_id,
  km.legacy_key,
  mold_km.new_id,
  src.shard_no,
  src.shard_count,
  src.merge_strategy,
  src.merged_at,
  src.source_shards,
  src.status
FROM staging.raw_mold_shard_merge src
JOIN staging.key_map km
  ON km.domain = 'mj'
 AND km.entity = 'mold_shard_merge'
 AND km.legacy_key = src.legacy_key
JOIN staging.key_map mold_km
  ON mold_km.domain = 'mj'
 AND mold_km.entity = 'mold'
 AND mold_km.legacy_key = src.mold_legacy_key;

-- 4. BOM 表 (mold_bom)
INSERT INTO staging.mold_bom (
  id, legacy_key, mold_id, parent_legacy_key, component_no, component_name,
  quantity, unit, level_no, position, created_at
)
SELECT
  km.new_id,
  km.legacy_key,
  mold_km.new_id,
  src.parent_legacy_key,
  src.component_no,
  src.component_name,
  src.quantity,
  src.unit,
  src.level_no,
  src.position,
  src.created_at
FROM staging.raw_mold_bom src
JOIN staging.key_map km
  ON km.domain = 'mj'
 AND km.entity = 'mold_bom'
 AND km.legacy_key = src.legacy_key
JOIN staging.key_map mold_km
  ON mold_km.domain = 'mj'
 AND mold_km.entity = 'mold'
 AND mold_km.legacy_key = src.mold_legacy_key;

-- 5. 校验表 (mold_check)
INSERT INTO staging.mold_check (
  id, legacy_key, mold_id, check_no, check_type, check_result,
  checked_by, checked_at, remark
)
SELECT
  km.new_id,
  km.legacy_key,
  mold_km.new_id,
  src.check_no,
  src.check_type,
  src.check_result,
  src.checked_by,
  src.checked_at,
  src.remark
FROM staging.raw_mold_check src
JOIN staging.key_map km
  ON km.domain = 'mj'
 AND km.entity = 'mold_check'
 AND km.legacy_key = src.legacy_key
JOIN staging.key_map mold_km
  ON mold_km.domain = 'mj'
 AND mold_km.entity = 'mold'
 AND mold_km.legacy_key = src.mold_legacy_key;

-- 6. 行数一致性校验: 与 manifest.json 的 row_count 对齐
DO $$
DECLARE
  v_mold        bigint;
  v_shard_merge bigint;
  v_bom         bigint;
  v_check       bigint;
BEGIN
  SELECT count(*) INTO v_mold        FROM staging.mold;
  SELECT count(*) INTO v_shard_merge FROM staging.mold_shard_merge;
  SELECT count(*) INTO v_bom         FROM staging.mold_bom;
  SELECT count(*) INTO v_check       FROM staging.mold_check;

  IF v_mold <> 128 THEN
    RAISE EXCEPTION 'mold 行数不一致: 期望 128, 实际 %', v_mold;
  END IF;
  IF v_shard_merge <> 64 THEN
    RAISE EXCEPTION 'mold_shard_merge 行数不一致: 期望 64, 实际 %', v_shard_merge;
  END IF;
  IF v_bom <> 512 THEN
    RAISE EXCEPTION 'mold_bom 行数不一致: 期望 512, 实际 %', v_bom;
  END IF;
  IF v_check <> 256 THEN
    RAISE EXCEPTION 'mold_check 行数不一致: 期望 256, 实际 %', v_check;
  END IF;
END $$;

COMMIT;
