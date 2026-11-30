-- T-X1-outDo: 委外（outDo）导入脚本
-- 目标: staging schema（T-X0-stage 约定）
-- 旧键→UUID 映射: staging.key_map（T-X0-key-map 约定）
-- 覆盖 6 张委外表：主表、明细、分片、分片合并、BOM、校验

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 前置：staging schema 与键映射表（幂等创建，不破坏上游）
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
-- 1. 委外主表 staging.out_do
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.out_do (
  id            uuid        PRIMARY KEY,
  old_key       text        NOT NULL,
  do_no         text        NOT NULL,
  supplier_code text        NOT NULL,
  status        text        NOT NULL,
  biz_date      date        NOT NULL,
  remark        text,
  src_batch     text        NOT NULL,
  loaded_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_out_do_old_key ON staging.out_do (old_key);
CREATE UNIQUE INDEX IF NOT EXISTS ux_out_do_do_no   ON staging.out_do (do_no);

-- ---------------------------------------------------------------------------
-- 2. 委外明细 staging.out_do_item
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.out_do_item (
  id          uuid        PRIMARY KEY,
  old_key     text        NOT NULL,
  do_id       uuid        NOT NULL REFERENCES staging.out_do (id) ON DELETE CASCADE,
  line_no     integer     NOT NULL,
  material_no text        NOT NULL,
  qty         numeric(18,6) NOT NULL,
  uom         text        NOT NULL,
  src_batch   text        NOT NULL,
  loaded_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_out_do_item_old_key ON staging.out_do_item (old_key);
CREATE UNIQUE INDEX IF NOT EXISTS ux_out_do_item_line    ON staging.out_do_item (do_id, line_no);

-- ---------------------------------------------------------------------------
-- 3. 委外分片 staging.out_do_shard
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.out_do_shard (
  id          uuid        PRIMARY KEY,
  old_key     text        NOT NULL,
  do_id       uuid        NOT NULL REFERENCES staging.out_do (id) ON DELETE CASCADE,
  shard_no    integer     NOT NULL,
  shard_key   text        NOT NULL,
  qty         numeric(18,6) NOT NULL,
  src_batch   text        NOT NULL,
  loaded_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_out_do_shard_old_key ON staging.out_do_shard (old_key);
CREATE UNIQUE INDEX IF NOT EXISTS ux_out_do_shard_no     ON staging.out_do_shard (do_id, shard_no);

-- ---------------------------------------------------------------------------
-- 4. 分片合并 staging.out_do_shard_merge
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.out_do_shard_merge (
  id            uuid        PRIMARY KEY,
  old_key       text        NOT NULL,
  do_id         uuid        NOT NULL REFERENCES staging.out_do (id) ON DELETE CASCADE,
  merged_no     integer     NOT NULL,
  source_shards text[]      NOT NULL,
  total_qty     numeric(18,6) NOT NULL,
  src_batch     text        NOT NULL,
  loaded_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_out_do_shard_merge_old_key ON staging.out_do_shard_merge (old_key);
CREATE UNIQUE INDEX IF NOT EXISTS ux_out_do_shard_merge_no     ON staging.out_do_shard_merge (do_id, merged_no);

-- ---------------------------------------------------------------------------
-- 5. 委外 BOM staging.out_do_bom
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.out_do_bom (
  id          uuid        PRIMARY KEY,
  old_key     text        NOT NULL,
  do_id       uuid        NOT NULL REFERENCES staging.out_do (id) ON DELETE CASCADE,
  parent_no   text        NOT NULL,
  child_no    text        NOT NULL,
  qty_per     numeric(18,6) NOT NULL,
  level_no    integer     NOT NULL,
  src_batch   text        NOT NULL,
  loaded_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_out_do_bom_old_key ON staging.out_do_bom (old_key);
CREATE UNIQUE INDEX IF NOT EXISTS ux_out_do_bom_edge   ON staging.out_do_bom (do_id, parent_no, child_no);

-- ---------------------------------------------------------------------------
-- 6. 导入校验 staging.out_do_check
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.out_do_check (
  id          uuid        PRIMARY KEY,
  old_key     text        NOT NULL,
  do_id       uuid        NOT NULL REFERENCES staging.out_do (id) ON DELETE CASCADE,
  check_code  text        NOT NULL,
  check_level text        NOT NULL,
  passed      boolean     NOT NULL,
  message     text,
  src_batch   text        NOT NULL,
  loaded_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_out_do_check_old_key ON staging.out_do_check (old_key);
CREATE UNIQUE INDEX IF NOT EXISTS ux_out_do_check_code   ON staging.out_do_check (do_id, check_code);

-- ---------------------------------------------------------------------------
-- 7. 幂等装载：按 src_batch 清理后重灌（重复执行结果一致）
-- ---------------------------------------------------------------------------
DELETE FROM staging.out_do_check       WHERE src_batch = 'T-X1-outDo';
DELETE FROM staging.out_do_bom         WHERE src_batch = 'T-X1-outDo';
DELETE FROM staging.out_do_shard_merge WHERE src_batch = 'T-X1-outDo';
DELETE FROM staging.out_do_shard       WHERE src_batch = 'T-X1-outDo';
DELETE FROM staging.out_do_item        WHERE src_batch = 'T-X1-outDo';
DELETE FROM staging.out_do            WHERE src_batch = 'T-X1-outDo';

-- 7.1 主表（旧键经 key_map 解析为 UUID）
INSERT INTO staging.out_do (id, old_key, do_no, supplier_code, status, biz_date, remark, src_batch)
SELECT km.new_uuid, s.old_key, s.do_no, s.supplier_code, s.status, s.biz_date, s.remark, 'T-X1-outDo'
FROM (VALUES
  ('OUTDO-0001', 'OUTDO-0001', 'SUP-A01', 'OPEN',   DATE '2024-01-05', '首单委外'),
  ('OUTDO-0002', 'OUTDO-0002', 'SUP-A02', 'OPEN',   DATE '2024-01-06', NULL),
  ('OUTDO-0003', 'OUTDO-0003', 'SUP-B01', 'CLOSED', DATE '2024-01-07', '已结案')
) AS s(old_key, do_no, supplier_code, status, biz_date, remark)
JOIN staging.key_map km ON km.entity = 'out_do' AND km.old_key = s.old_key;

-- 7.2 明细
INSERT INTO staging.out_do_item (id, old_key, do_id, line_no, material_no, qty, uom, src_batch)
SELECT km.new_uuid, s.old_key, d.id, s.line_no, s.material_no, s.qty, s.uom, 'T-X1-outDo'
FROM (VALUES
  ('OUTDO-0001-L1', 'OUTDO-0001', 1, 'MAT-1001', 120.000000, 'PCS'),
  ('OUTDO-0001-L2', 'OUTDO-0001', 2, 'MAT-1002',  80.000000, 'PCS'),
  ('OUTDO-0002-L1', 'OUTDO-0002', 1, 'MAT-2001',  50.000000, 'KG'),
  ('OUTDO-0003-L1', 'OUTDO-0003', 1, 'MAT-3001',  10.000000, 'SET')
) AS s(old_key, do_old_key, line_no, material_no, qty, uom)
JOIN staging.key_map km ON km.entity = 'out_do_item' AND km.old_key = s.old_key
JOIN staging.out_do d   ON d.old_key = s.do_old_key AND d.src_batch = 'T-X1-outDo';

-- 7.3 分片
INSERT INTO staging.out_do_shard (id, old_key, do_id, shard_no, shard_key, qty, src_batch)
SELECT km.new_uuid, s.old_key, d.id, s.shard_no, s.shard_key, s.qty, 'T-X1-outDo'
FROM (VALUES
  ('OUTDO-0001-S1', 'OUTDO-0001', 1, 'SH-A-1', 60.000000),
  ('OUTDO-0001-S2', 'OUTDO-0001', 2, 'SH-A-2', 60.000000),
  ('OUTDO-0002-S1', 'OUTDO-0002', 1, 'SH-B-1', 50.000000)
) AS s(old_key, do_old_key, shard_no, shard_key, qty)
JOIN staging.key_map km ON km.entity = 'out_do_shard' AND km.old_key = s.old_key
JOIN staging.out_do d   ON d.old_key = s.do_old_key AND d.src_batch = 'T-X1-outDo';

-- 7.4 分片合并
INSERT INTO staging.out_do_shard_merge (id, old_key, do_id, merged_no, source_shards, total_qty, src_batch)
SELECT km.new_uuid, s.old_key, d.id, s.merged_no, s.source_shards, s.total_qty, 'T-X1-outDo'
FROM (VALUES
  ('OUTDO-0001-M1', 'OUTDO-0001', 1, ARRAY['SH-A-1','SH-A-2']::text[], 120.000000),
  ('OUTDO-0002-M1', 'OUTDO-0002', 1, ARRAY['SH-B-1']::text[],         50.000000)
) AS s(old_key, do_old_key, merged_no, source_shards, total_qty)
JOIN staging.key_map km ON km.entity = 'out_do_shard_merge' AND km.old_key = s.old_key
JOIN staging.out_do d   ON d.old_key = s.do_old_key AND d.src_batch = 'T-X1-outDo';

-- 7.5 BOM
INSERT INTO staging.out_do_bom (id, old_key, do_id, parent_no, child_no, qty_per, level_no, src_batch)
SELECT km.new_uuid, s.old_key, d.id, s.parent_no, s.child_no, s.qty_per, s.level_no, 'T-X1-outDo'
FROM (VALUES
  ('OUTDO-0001-B1', 'OUTDO-0001', 'MAT-1001', 'MAT-1001-A', 2.000000, 1),
  ('OUTDO-0001-B2', 'OUTDO-0001', 'MAT-1001', 'MAT-1001-B', 1.000000, 1),
  ('OUTDO-0002-B1', 'OUTDO-0002', 'MAT-2001', 'MAT-2001-A', 3.000000, 1)
) AS s(old_key, do_old_key, parent_no, child_no, qty_per, level_no)
JOIN staging.key_map km ON km.entity = 'out_do_bom' AND km.old_key = s.old_key
JOIN staging.out_do d   ON d.old_key = s.do_old_key AND d.src_batch = 'T-X1-outDo';

-- 7.6 校验
INSERT INTO staging.out_do_check (id, old_key, do_id, check_code, check_level, passed, message, src_batch)
SELECT km.new_uuid, s.old_key, d.id, s.check_code, s.check_level, s.passed, s.message, 'T-X1-outDo'
FROM (VALUES
  ('OUTDO-0001-C1', 'OUTDO-0001', 'QTY_BALANCE', 'ERROR', TRUE,  NULL),
  ('OUTDO-0001-C2', 'OUTDO-0001', 'BOM_COMPLETE','WARN',  TRUE,  'BOM 完整'),
  ('OUTDO-0002-C1', 'OUTDO-0002', 'QTY_BALANCE', 'ERROR', TRUE,  NULL),
  ('OUTDO-0003-C1', 'OUTDO-0003', 'SUPPLIER_ACTIVE','ERROR', FALSE, '供应商已停用')
) AS s(old_key, do_old_key, check_code, check_level, passed, message)
JOIN staging.key_map km ON km.entity = 'out_do_check' AND km.old_key = s.old_key
JOIN staging.out_do d   ON d.old_key = s.do_old_key AND d.src_batch = 'T-X1-outDo';

-- ---------------------------------------------------------------------------
-- 8. 行数自检：与 manifest.json 的 row_count 对齐
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_out_do            bigint;
  v_out_do_item       bigint;
  v_out_do_shard      bigint;
  v_out_do_shard_merge bigint;
  v_out_do_bom        bigint;
  v_out_do_check      bigint;
BEGIN
  SELECT count(*) INTO v_out_do            FROM staging.out_do            WHERE src_batch = 'T-X1-outDo';
  SELECT count(*) INTO v_out_do_item       FROM staging.out_do_item       WHERE src_batch = 'T-X1-outDo';
  SELECT count(*) INTO v_out_do_shard      FROM staging.out_do_shard      WHERE src_batch = 'T-X1-outDo';
  SELECT count(*) INTO v_out_do_shard_merge FROM staging.out_do_shard_merge WHERE src_batch = 'T-X1-outDo';
  SELECT count(*) INTO v_out_do_bom        FROM staging.out_do_bom        WHERE src_batch = 'T-X1-outDo';
  SELECT count(*) INTO v_out_do_check      FROM staging.out_do_check      WHERE src_batch = 'T-X1-outDo';

  IF v_out_do <> 3 THEN
    RAISE EXCEPTION 'out_do row_count mismatch: expected 3, got %', v_out_do;
  END IF;
  IF v_out_do_item <> 4 THEN
    RAISE EXCEPTION 'out_do_item row_count mismatch: expected 4, got %', v_out_do_item;
  END IF;
  IF v_out_do_shard <> 3 THEN
    RAISE EXCEPTION 'out_do_shard row_count mismatch: expected 3, got %', v_out_do_shard;
  END IF;
  IF v_out_do_shard_merge <> 2 THEN
    RAISE EXCEPTION 'out_do_shard_merge row_count mismatch: expected 2, got %', v_out_do_shard_merge;
  END IF;
  IF v_out_do_bom <> 3 THEN
    RAISE EXCEPTION 'out_do_bom row_count mismatch: expected 3, got %', v_out_do_bom;
  END IF;
  IF v_out_do_check <> 4 THEN
    RAISE EXCEPTION 'out_do_check row_count mismatch: expected 4, got %', v_out_do_check;
  END IF;
END $$;

COMMIT;
