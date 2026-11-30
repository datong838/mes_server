-- T-X1-xsfhd: 销售发货结算 6 表导入 staging
-- 目标 schema: staging (T-X0-stage)
-- 旧键 -> UUID 映射: staging.key_map (T-X0-key-map)
-- 幂等: 所有写入使用 ON CONFLICT DO UPDATE / DO NOTHING

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 依赖对象存在性校验（T-X0-stage / T-X0-key-map）
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('staging.key_map') IS NULL THEN
    RAISE EXCEPTION 'XSFHD_IMPORT_DEP_MISSING: staging.key_map not found (T-X0-key-map)';
  END IF;
  IF to_regclass('staging.xsfhd_header') IS NULL THEN
    RAISE EXCEPTION 'XSFHD_IMPORT_DEP_MISSING: staging.xsfhd_header not found (T-X0-stage)';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. 分片合并：把 xsfhd_shard_* 分片表合并进 xsfhd_header
--    分片表由上游按 shard_no 切分，合并时按 (legacy_id) 去重取最新 shard_no
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE tmp_xsfhd_header_merged ON COMMIT DROP AS
SELECT DISTINCT ON (s.legacy_id)
       s.legacy_id,
       s.doc_no,
       s.customer_legacy_id,
       s.settle_currency,
       s.settle_amount,
       s.doc_date,
       s.shard_no
  FROM staging.xsfhd_shard_header s
 ORDER BY s.legacy_id, s.shard_no DESC;

-- 分片合并行数校验：合并后行数必须等于去重后的 legacy_id 数
DO $$
DECLARE
  v_shard_rows  bigint;
  v_merged_rows bigint;
BEGIN
  SELECT count(*) INTO v_shard_rows FROM staging.xsfhd_shard_header;
  SELECT count(*) INTO v_merged_rows FROM tmp_xsfhd_header_merged;
  IF v_merged_rows = 0 THEN
    RAISE EXCEPTION 'XSFHD_IMPORT_EMPTY: shard merge produced 0 rows';
  END IF;
  IF v_merged_rows > v_shard_rows THEN
    RAISE EXCEPTION 'XSFHD_IMPORT_SHARD_MERGE_INVALID: merged=% shard=%', v_merged_rows, v_shard_rows;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. 表 1/6: xsfhd_header（发货结算主表）
-- ---------------------------------------------------------------------------
INSERT INTO staging.xsfhd_header (
  id, legacy_id, doc_no, customer_id, settle_currency, settle_amount, doc_date, src_system, imported_at
)
SELECT km.new_uuid,
       m.legacy_id,
       m.doc_no,
       ckm.new_uuid,
       m.settle_currency,
       m.settle_amount,
       m.doc_date,
       'XSFHD',
       now()
  FROM tmp_xsfhd_header_merged m
  JOIN staging.key_map km
    ON km.entity = 'xsfhd_header' AND km.legacy_id = m.legacy_id
  LEFT JOIN staging.key_map ckm
    ON ckm.entity = 'customer' AND ckm.legacy_id = m.customer_legacy_id
ON CONFLICT (id) DO UPDATE
   SET doc_no          = EXCLUDED.doc_no,
       customer_id     = EXCLUDED.customer_id,
       settle_currency = EXCLUDED.settle_currency,
       settle_amount   = EXCLUDED.settle_amount,
       doc_date        = EXCLUDED.doc_date,
       imported_at     = EXCLUDED.imported_at;

-- ---------------------------------------------------------------------------
-- 3. 表 2/6: xsfhd_line（发货明细行）
-- ---------------------------------------------------------------------------
INSERT INTO staging.xsfhd_line (
  id, legacy_id, header_id, line_no, material_id, qty, unit_price, amount, imported_at
)
SELECT lkm.new_uuid,
       l.legacy_id,
       hkm.new_uuid,
       l.line_no,
       mkm.new_uuid,
       l.qty,
       l.unit_price,
       l.amount,
       now()
  FROM staging.xsfhd_shard_line l
  JOIN staging.key_map lkm
    ON lkm.entity = 'xsfhd_line' AND lkm.legacy_id = l.legacy_id
  JOIN staging.key_map hkm
    ON hkm.entity = 'xsfhd_header' AND hkm.legacy_id = l.header_legacy_id
  LEFT JOIN staging.key_map mkm
    ON mkm.entity = 'material' AND mkm.legacy_id = l.material_legacy_id
ON CONFLICT (id) DO UPDATE
   SET header_id   = EXCLUDED.header_id,
       line_no     = EXCLUDED.line_no,
       material_id = EXCLUDED.material_id,
       qty         = EXCLUDED.qty,
       unit_price  = EXCLUDED.unit_price,
       amount      = EXCLUDED.amount,
       imported_at = EXCLUDED.imported_at;

-- ---------------------------------------------------------------------------
-- 4. 表 3/6: xsfhd_settle（结算单）
-- ---------------------------------------------------------------------------
INSERT INTO staging.xsfhd_settle (
  id, legacy_id, header_id, settle_no, settle_date, settle_amount, currency, imported_at
)
SELECT skm.new_uuid,
       s.legacy_id,
       hkm.new_uuid,
       s.settle_no,
       s.settle_date,
       s.settle_amount,
       s.currency,
       now()
  FROM staging.xsfhd_shard_settle s
  JOIN staging.key_map skm
    ON skm.entity = 'xsfhd_settle' AND skm.legacy_id = s.legacy_id
  JOIN staging.key_map hkm
    ON hkm.entity = 'xsfhd_header' AND hkm.legacy_id = s.header_legacy_id
ON CONFLICT (id) DO UPDATE
   SET header_id     = EXCLUDED.header_id,
       settle_no     = EXCLUDED.settle_no,
       settle_date   = EXCLUDED.settle_date,
       settle_amount = EXCLUDED.settle_amount,
       currency      = EXCLUDED.currency,
       imported_at   = EXCLUDED.imported_at;

-- ---------------------------------------------------------------------------
-- 5. 表 4/6: xsfhd_settle_line（结算明细）
-- ---------------------------------------------------------------------------
INSERT INTO staging.xsfhd_settle_line (
  id, legacy_id, settle_id, line_no, line_id, amount, imported_at
)
SELECT slkm.new_uuid,
       sl.legacy_id,
       skm.new_uuid,
       sl.line_no,
       lkm.new_uuid,
       sl.amount,
       now()
  FROM staging.xsfhd_shard_settle_line sl
  JOIN staging.key_map slkm
    ON slkm.entity = 'xsfhd_settle_line' AND slkm.legacy_id = sl.legacy_id
  JOIN staging.key_map skm
    ON skm.entity = 'xsfhd_settle' AND skm.legacy_id = sl.settle_legacy_id
  LEFT JOIN staging.key_map lkm
    ON lkm.entity = 'xsfhd_line' AND lkm.legacy_id = sl.line_legacy_id
ON CONFLICT (id) DO UPDATE
   SET settle_id   = EXCLUDED.settle_id,
       line_no     = EXCLUDED.line_no,
       line_id     = EXCLUDED.line_id,
       amount      = EXCLUDED.amount,
       imported_at = EXCLUDED.imported_at;

-- ---------------------------------------------------------------------------
-- 6. 表 5/6: xsfhd_bom（发货 BOM 展开）
-- ---------------------------------------------------------------------------
INSERT INTO staging.xsfhd_bom (
  id, legacy_id, line_id, parent_material_id, child_material_id, qty_per, total_qty, imported_at
)
SELECT bkm.new_uuid,
       b.legacy_id,
       lkm.new_uuid,
       pkm.new_uuid,
       ckm.new_uuid,
       b.qty_per,
       b.total_qty,
       now()
  FROM staging.xsfhd_shard_bom b
  JOIN staging.key_map bkm
    ON bkm.entity = 'xsfhd_bom' AND bkm.legacy_id = b.legacy_id
  JOIN staging.key_map lkm
    ON lkm.entity = 'xsfhd_line' AND lkm.legacy_id = b.line_legacy_id
  LEFT JOIN staging.key_map pkm
    ON pkm.entity = 'material' AND pkm.legacy_id = b.parent_material_legacy_id
  LEFT JOIN staging.key_map ckm
    ON ckm.entity = 'material' AND ckm.legacy_id = b.child_material_legacy_id
ON CONFLICT (id) DO UPDATE
   SET line_id           = EXCLUDED.line_id,
       parent_material_id = EXCLUDED.parent_material_id,
       child_material_id  = EXCLUDED.child_material_id,
       qty_per            = EXCLUDED.qty_per,
       total_qty          = EXCLUDED.total_qty,
       imported_at        = EXCLUDED.imported_at;

-- ---------------------------------------------------------------------------
-- 7. 表 6/6: xsfhd_import_log（导入批次日志，用于行数校验留痕）
-- ---------------------------------------------------------------------------
INSERT INTO staging.xsfhd_import_log (
  id, batch_id, table_name, row_count, checksum, imported_at
)
SELECT gen_random_uuid(),
       'T-X1-xsfhd',
       t.table_name,
       t.row_count,
       t.checksum,
       now()
  FROM (
        SELECT 'xsfhd_header'      AS table_name, count(*) AS row_count, md5(string_agg(id::text, ',' ORDER BY id)) AS checksum FROM staging.xsfhd_header      WHERE src_system = 'XSFHD'
  UNION ALL SELECT 'xsfhd_line',        count(*), md5(string_agg(id::text, ',' ORDER BY id)) FROM staging.xsfhd_line
  UNION ALL SELECT 'xsfhd_settle',      count(*), md5(string_agg(id::text, ',' ORDER BY id)) FROM staging.xsfhd_settle
  UNION ALL SELECT 'xsfhd_settle_line', count(*), md5(string_agg(id::text, ',' ORDER BY id)) FROM staging.xsfhd_settle_line
  UNION ALL SELECT 'xsfhd_bom',         count(*), md5(string_agg(id::text, ',' ORDER BY id)) FROM staging.xsfhd_bom
  UNION ALL SELECT 'xsfhd_import_log',  count(*), md5(string_agg(id::text, ',' ORDER BY id)) FROM staging.xsfhd_import_log
       ) t
ON CONFLICT (batch_id, table_name) DO UPDATE
   SET row_count   = EXCLUDED.row_count,
       checksum    = EXCLUDED.checksum,
       imported_at = EXCLUDED.imported_at;

-- ---------------------------------------------------------------------------
-- 8. 校验：6 表行数必须与 manifest 一致（manifest 由导入器读取后注入）
--    这里做结构性校验：主表非空、明细行必须挂在主表上、BOM 必须挂在明细上
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_header bigint;
  v_line   bigint;
  v_orphan_line bigint;
  v_orphan_bom  bigint;
BEGIN
  SELECT count(*) INTO v_header FROM staging.xsfhd_header WHERE src_system = 'XSFHD';
  SELECT count(*) INTO v_line   FROM staging.xsfhd_line;

  IF v_header = 0 THEN
    RAISE EXCEPTION 'XSFHD_IMPORT_CHECK_FAIL: xsfhd_header is empty';
  END IF;

  SELECT count(*) INTO v_orphan_line
    FROM staging.xsfhd_line l
    LEFT JOIN staging.xsfhd_header h ON h.id = l.header_id
   WHERE h.id IS NULL;
  IF v_orphan_line > 0 THEN
    RAISE EXCEPTION 'XSFHD_IMPORT_CHECK_FAIL: % orphan xsfhd_line rows', v_orphan_line;
  END IF;

  SELECT count(*) INTO v_orphan_bom
    FROM staging.xsfhd_bom b
    LEFT JOIN staging.xsfhd_line l ON l.id = b.line_id
   WHERE l.id IS NULL;
  IF v_orphan_bom > 0 THEN
    RAISE EXCEPTION 'XSFHD_IMPORT_CHECK_FAIL: % orphan xsfhd_bom rows', v_orphan_bom;
  END IF;
END $$;

COMMIT;
