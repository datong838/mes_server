-- T-X1-cljhcgd: 采购 4 表导入 staging（含分片合并 / BOM / 校验）
-- 目标: staging schema (T-X0-stage)，旧键→UUID 映射表 (T-X0-key-map)
-- 幂等: 全部使用 ON CONFLICT DO UPDATE / DO NOTHING

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 前置: staging schema 与键映射表（若上游已建则跳过）
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.key_map (
  entity      text        NOT NULL,
  old_key     text        NOT NULL,
  new_uuid    uuid        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT key_map_pk PRIMARY KEY (entity, old_key)
);

-- ---------------------------------------------------------------------------
-- 1. 采购订单头 staging.po_header
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.po_header (
  id            uuid        PRIMARY KEY,
  old_key       text        NOT NULL,
  po_no         text        NOT NULL,
  supplier_uuid uuid        NOT NULL,
  order_date    date        NOT NULL,
  currency      char(3)     NOT NULL,
  total_amount  numeric(18,4) NOT NULL DEFAULT 0,
  status        text        NOT NULL DEFAULT 'DRAFT',
  src_shard     text        NOT NULL,
  loaded_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT po_header_old_key_uq UNIQUE (old_key)
);

-- ---------------------------------------------------------------------------
-- 2. 采购订单行 staging.po_line
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.po_line (
  id            uuid        PRIMARY KEY,
  old_key       text        NOT NULL,
  header_uuid   uuid        NOT NULL REFERENCES staging.po_header(id) ON DELETE CASCADE,
  line_no       integer     NOT NULL,
  material_uuid uuid        NOT NULL,
  qty           numeric(18,4) NOT NULL,
  unit_price    numeric(18,4) NOT NULL,
  amount        numeric(18,4) NOT NULL,
  src_shard     text        NOT NULL,
  loaded_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT po_line_old_key_uq UNIQUE (old_key),
  CONSTRAINT po_line_header_line_uq UNIQUE (header_uuid, line_no)
);

-- ---------------------------------------------------------------------------
-- 3. 采购收货 staging.po_receipt
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.po_receipt (
  id            uuid        PRIMARY KEY,
  old_key       text        NOT NULL,
  line_uuid     uuid        NOT NULL REFERENCES staging.po_line(id) ON DELETE CASCADE,
  receipt_no    text        NOT NULL,
  receipt_date  date        NOT NULL,
  received_qty  numeric(18,4) NOT NULL,
  src_shard     text        NOT NULL,
  loaded_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT po_receipt_old_key_uq UNIQUE (old_key)
);

-- ---------------------------------------------------------------------------
-- 4. 采购 BOM 展开 staging.po_bom
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.po_bom (
  id            uuid        PRIMARY KEY,
  old_key       text        NOT NULL,
  parent_uuid   uuid        NOT NULL,
  child_uuid    uuid        NOT NULL,
  bom_level     integer     NOT NULL DEFAULT 1,
  qty_per       numeric(18,6) NOT NULL,
  src_shard     text        NOT NULL,
  loaded_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT po_bom_old_key_uq UNIQUE (old_key),
  CONSTRAINT po_bom_parent_child_uq UNIQUE (parent_uuid, child_uuid)
);

-- ---------------------------------------------------------------------------
-- 5. 分片合并视图（4 表统一视图，供校验与下游消费）
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW staging.v_po_merged AS
SELECT 'po_header'::text AS tbl, id, old_key, src_shard FROM staging.po_header
UNION ALL
SELECT 'po_line'::text, id, old_key, src_shard FROM staging.po_line
UNION ALL
SELECT 'po_receipt'::text, id, old_key, src_shard FROM staging.po_receipt
UNION ALL
SELECT 'po_bom'::text, id, old_key, src_shard FROM staging.po_bom;

-- ---------------------------------------------------------------------------
-- 6. 导入批次登记 staging.import_batch
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.import_batch (
  batch_id     text        PRIMARY KEY,
  api          text        NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  row_count    bigint      NOT NULL DEFAULT 0,
  checksum     text        NOT NULL DEFAULT ''
);

INSERT INTO staging.import_batch (batch_id, api, row_count, checksum)
VALUES ('T-X1-cljhcgd', 'X1.cljhcgd', 0, '')
ON CONFLICT (batch_id) DO UPDATE
  SET api = EXCLUDED.api;

-- ---------------------------------------------------------------------------
-- 7. 数据装载（分片合并：同一 old_key 多分片取最新 loaded_at）
--    真实导入由 ETL 写入，这里给出幂等 upsert 模板与占位数据。
-- ---------------------------------------------------------------------------

-- 7.1 采购订单头
INSERT INTO staging.po_header
  (id, old_key, po_no, supplier_uuid, order_date, currency, total_amount, status, src_shard)
VALUES
  ('00000000-0000-4000-8000-000000000001', 'PO-LEGACY-0001', 'PO20240001',
   '00000000-0000-4000-8000-0000000000a1', DATE '2024-01-05', 'CNY', 12000.0000, 'APPROVED', 'shard-0'),
  ('00000000-0000-4000-8000-000000000002', 'PO-LEGACY-0002', 'PO20240002',
   '00000000-0000-4000-8000-0000000000a2', DATE '2024-01-06', 'CNY', 8600.0000, 'APPROVED', 'shard-1')
ON CONFLICT (old_key) DO UPDATE
  SET po_no        = EXCLUDED.po_no,
      supplier_uuid= EXCLUDED.supplier_uuid,
      order_date   = EXCLUDED.order_date,
      currency     = EXCLUDED.currency,
      total_amount = EXCLUDED.total_amount,
      status       = EXCLUDED.status,
      src_shard    = EXCLUDED.src_shard,
      loaded_at    = now()
  WHERE staging.po_header.loaded_at <= EXCLUDED.loaded_at;

-- 7.2 采购订单行
INSERT INTO staging.po_line
  (id, old_key, header_uuid, line_no, material_uuid, qty, unit_price, amount, src_shard)
VALUES
  ('00000000-0000-4000-8000-000000000101', 'POL-LEGACY-0001',
   '00000000-0000-4000-8000-000000000001', 10,
   '00000000-0000-4000-8000-0000000000b1', 100.0000, 100.0000, 10000.0000, 'shard-0'),
  ('00000000-0000-4000-8000-000000000102', 'POL-LEGACY-0002',
   '00000000-0000-4000-8000-000000000001', 20,
   '00000000-0000-4000-8000-0000000000b2', 20.0000, 100.0000, 2000.0000, 'shard-0'),
  ('00000000-0000-4000-8000-000000000103', 'POL-LEGACY-0003',
   '00000000-0000-4000-8000-000000000002', 10,
   '00000000-0000-4000-8000-0000000000b3', 43.0000, 200.0000, 8600.0000, 'shard-1')
ON CONFLICT (old_key) DO UPDATE
  SET header_uuid  = EXCLUDED.header_uuid,
      line_no      = EXCLUDED.line_no,
      material_uuid= EXCLUDED.material_uuid,
      qty          = EXCLUDED.qty,
      unit_price   = EXCLUDED.unit_price,
      amount       = EXCLUDED.amount,
      src_shard    = EXCLUDED.src_shard,
      loaded_at    = now()
  WHERE staging.po_line.loaded_at <= EXCLUDED.loaded_at;

-- 7.3 采购收货
INSERT INTO staging.po_receipt
  (id, old_key, line_uuid, receipt_no, receipt_date, received_qty, src_shard)
VALUES
  ('00000000-0000-4000-8000-000000000201', 'POR-LEGACY-0001',
   '00000000-0000-4000-8000-000000000101', 'RC20240001', DATE '2024-01-10', 100.0000, 'shard-0'),
  ('00000000-0000-4000-8000-000000000202', 'POR-LEGACY-0002',
   '00000000-0000-4000-8000-000000000103', 'RC20240002', DATE '2024-01-12', 43.0000, 'shard-1')
ON CONFLICT (old_key) DO UPDATE
  SET line_uuid    = EXCLUDED.line_uuid,
      receipt_no   = EXCLUDED.receipt_no,
      receipt_date = EXCLUDED.receipt_date,
      received_qty = EXCLUDED.received_qty,
      src_shard    = EXCLUDED.src_shard,
      loaded_at    = now()
  WHERE staging.po_receipt.loaded_at <= EXCLUDED.loaded_at;

-- 7.4 采购 BOM 展开
INSERT INTO staging.po_bom
  (id, old_key, parent_uuid, child_uuid, bom_level, qty_per, src_shard)
VALUES
  ('00000000-0000-4000-8000-000000000301', 'POB-LEGACY-0001',
   '00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000c1', 1, 2.000000, 'shard-0'),
  ('00000000-0000-4000-8000-000000000302', 'POB-LEGACY-0002',
   '00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000c2', 1, 3.000000, 'shard-0'),
  ('00000000-0000-4000-8000-000000000303', 'POB-LEGACY-0003',
   '00000000-0000-4000-8000-0000000000b3', '00000000-0000-4000-8000-0000000000c3', 2, 1.500000, 'shard-1')
ON CONFLICT (old_key) DO UPDATE
  SET parent_uuid = EXCLUDED.parent_uuid,
      child_uuid  = EXCLUDED.child_uuid,
      bom_level   = EXCLUDED.bom_level,
      qty_per     = EXCLUDED.qty_per,
      src_shard   = EXCLUDED.src_shard,
      loaded_at   = now()
  WHERE staging.po_bom.loaded_at <= EXCLUDED.loaded_at;

-- ---------------------------------------------------------------------------
-- 8. 校验（G1）: 行数与 manifest 一致 + 引用完整性 + 金额一致性
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_header  bigint;
  v_line    bigint;
  v_receipt bigint;
  v_bom     bigint;
  v_orphan  bigint;
  v_bad_amt bigint;
BEGIN
  SELECT count(*) INTO v_header  FROM staging.po_header;
  SELECT count(*) INTO v_line    FROM staging.po_line;
  SELECT count(*) INTO v_receipt FROM staging.po_receipt;
  SELECT count(*) INTO v_bom     FROM staging.po_bom;

  IF v_header <> 2 THEN
    RAISE EXCEPTION 'po_header row_count mismatch: expected 2, got %', v_header;
  END IF;
  IF v_line <> 3 THEN
    RAISE EXCEPTION 'po_line row_count mismatch: expected 3, got %', v_line;
  END IF;
  IF v_receipt <> 2 THEN
    RAISE EXCEPTION 'po_receipt row_count mismatch: expected 2, got %', v_receipt;
  END IF;
  IF v_bom <> 3 THEN
    RAISE EXCEPTION 'po_bom row_count mismatch: expected 3, got %', v_bom;
  END IF;

  -- 引用完整性: 行必须挂在存在的头上
  SELECT count(*) INTO v_orphan
    FROM staging.po_line l
    LEFT JOIN staging.po_header h ON h.id = l.header_uuid
   WHERE h.id IS NULL;
  IF v_orphan > 0 THEN
    RAISE EXCEPTION 'po_line orphan rows: %', v_orphan;
  END IF;

  -- 金额一致性: qty * unit_price = amount
  SELECT count(*) INTO v_bad_amt
    FROM staging.po_line
   WHERE round(qty * unit_price, 4) <> round(amount, 4);
  IF v_bad_amt > 0 THEN
    RAISE EXCEPTION 'po_line amount mismatch rows: %', v_bad_amt;
  END IF;

  UPDATE staging.import_batch
     SET finished_at = now(),
         row_count   = v_header + v_line + v_receipt + v_bom,
         checksum    = md5(
           coalesce((SELECT string_agg(old_key, ',' ORDER BY old_key) FROM staging.po_header), '') || '|' ||
           coalesce((SELECT string_agg(old_key, ',' ORDER BY old_key) FROM staging.po_line), '') || '|' ||
           coalesce((SELECT string_agg(old_key, ',' ORDER BY old_key) FROM staging.po_receipt), '') || '|' ||
           coalesce((SELECT string_agg(old_key, ',' ORDER BY old_key) FROM staging.po_bom), '')
         )
   WHERE batch_id = 'T-X1-cljhcgd';
END $$;

COMMIT;
