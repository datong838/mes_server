-- T-X3-e2e-material: e2e material verification script
-- Module: TNET / Domain: e2e
-- Purpose: end-to-end material inbound/outbound + procurement data flow,
--          with balance-checkable ledger tables.
-- Depends on: T-X2-basic (basic domain tables), T-X2-supply-sales (supply/sales tables)
--
-- This script is idempotent: it creates its own schema objects under
-- schema `e2e_material`, seeds deterministic fixture data, runs the
-- inbound/outbound/procurement flow, and asserts ledger balance.
-- Any failed assertion raises an exception (non-zero exit for psql -v ON_ERROR_STOP=1).

\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Schema
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS e2e_material;

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------

-- Material master (aligned with T-X2-basic material master)
CREATE TABLE IF NOT EXISTS e2e_material.material (
    material_id     TEXT PRIMARY KEY,
    material_code   TEXT NOT NULL UNIQUE,
    material_name   TEXT NOT NULL,
    unit            TEXT NOT NULL,
    safety_stock    NUMERIC(18, 4) NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Warehouse master
CREATE TABLE IF NOT EXISTS e2e_material.warehouse (
    warehouse_id    TEXT PRIMARY KEY,
    warehouse_code  TEXT NOT NULL UNIQUE,
    warehouse_name  TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Supplier master (aligned with T-X2-supply-sales supplier master)
CREATE TABLE IF NOT EXISTS e2e_material.supplier (
    supplier_id     TEXT PRIMARY KEY,
    supplier_code   TEXT NOT NULL UNIQUE,
    supplier_name   TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Purchase order header
CREATE TABLE IF NOT EXISTS e2e_material.purchase_order (
    po_id           TEXT PRIMARY KEY,
    po_no           TEXT NOT NULL UNIQUE,
    supplier_id     TEXT NOT NULL REFERENCES e2e_material.supplier (supplier_id),
    status          TEXT NOT NULL CHECK (status IN ('DRAFT', 'CONFIRMED', 'RECEIVED', 'CLOSED')),
    ordered_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Purchase order line
CREATE TABLE IF NOT EXISTS e2e_material.purchase_order_line (
    po_line_id      TEXT PRIMARY KEY,
    po_id           TEXT NOT NULL REFERENCES e2e_material.purchase_order (po_id),
    material_id     TEXT NOT NULL REFERENCES e2e_material.material (material_id),
    qty             NUMERIC(18, 4) NOT NULL CHECK (qty > 0),
    unit_price      NUMERIC(18, 4) NOT NULL CHECK (unit_price >= 0),
    UNIQUE (po_id, material_id)
);

-- Stock ledger: every movement is one immutable row.
-- direction: IN increases on_hand, OUT decreases on_hand.
CREATE TABLE IF NOT EXISTS e2e_material.stock_ledger (
    ledger_id       BIGSERIAL PRIMARY KEY,
    biz_type        TEXT NOT NULL CHECK (biz_type IN ('PURCHASE_IN', 'SALES_OUT', 'ADJUST_IN', 'ADJUST_OUT')),
    biz_no          TEXT NOT NULL,
    material_id     TEXT NOT NULL REFERENCES e2e_material.material (material_id),
    warehouse_id    TEXT NOT NULL REFERENCES e2e_material.warehouse (warehouse_id),
    direction       TEXT NOT NULL CHECK (direction IN ('IN', 'OUT')),
    qty             NUMERIC(18, 4) NOT NULL CHECK (qty > 0),
    unit_price      NUMERIC(18, 4) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    idempotency_key TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_stock_ledger_material
    ON e2e_material.stock_ledger (material_id, warehouse_id);

-- Stock balance: materialized on_hand per material/warehouse.
CREATE TABLE IF NOT EXISTS e2e_material.stock_balance (
    material_id     TEXT NOT NULL REFERENCES e2e_material.material (material_id),
    warehouse_id    TEXT NOT NULL REFERENCES e2e_material.warehouse (warehouse_id),
    on_hand_qty     NUMERIC(18, 4) NOT NULL DEFAULT 0,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (material_id, warehouse_id)
);

-- ---------------------------------------------------------------------------
-- 2. Fixture data (deterministic, idempotent)
-- ---------------------------------------------------------------------------
INSERT INTO e2e_material.material (material_id, material_code, material_name, unit, safety_stock)
VALUES
    ('MAT-001', 'M-001', 'Steel Plate',   'KG', 100),
    ('MAT-002', 'M-002', 'Copper Wire',   'M',  200),
    ('MAT-003', 'M-003', 'Aluminum Sheet', 'KG', 50)
ON CONFLICT (material_id) DO NOTHING;

INSERT INTO e2e_material.warehouse (warehouse_id, warehouse_code, warehouse_name)
VALUES
    ('WH-001', 'W-001', 'Main Warehouse'),
    ('WH-002', 'W-002', 'Secondary Warehouse')
ON CONFLICT (warehouse_id) DO NOTHING;

INSERT INTO e2e_material.supplier (supplier_id, supplier_code, supplier_name)
VALUES
    ('SUP-001', 'S-001', 'Acme Metals'),
    ('SUP-002', 'S-002', 'Global Copper Ltd')
ON CONFLICT (supplier_id) DO NOTHING;

INSERT INTO e2e_material.purchase_order (po_id, po_no, supplier_id, status)
VALUES
    ('PO-001', 'PO-2024-0001', 'SUP-001', 'CONFIRMED'),
    ('PO-002', 'PO-2024-0002', 'SUP-002', 'CONFIRMED')
ON CONFLICT (po_id) DO NOTHING;

INSERT INTO e2e_material.purchase_order_line (po_line_id, po_id, material_id, qty, unit_price)
VALUES
    ('POL-001', 'PO-001', 'MAT-001', 500, 12.50),
    ('POL-002', 'PO-001', 'MAT-003', 300, 8.00),
    ('POL-003', 'PO-002', 'MAT-002', 1000, 3.20)
ON CONFLICT (po_line_id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 3. Flow: purchase receipt -> stock IN, sales issue -> stock OUT
--    All inserts are idempotent via idempotency_key.
-- ---------------------------------------------------------------------------

-- 3.1 Purchase receipts (IN) derived from confirmed PO lines
INSERT INTO e2e_material.stock_ledger
    (biz_type, biz_no, material_id, warehouse_id, direction, qty, unit_price, idempotency_key)
SELECT
    'PURCHASE_IN',
    po.po_no,
    pol.material_id,
    'WH-001',
    'IN',
    pol.qty,
    pol.unit_price,
    'PURCHASE_IN:' || po.po_no || ':' || pol.material_id
FROM e2e_material.purchase_order po
JOIN e2e_material.purchase_order_line pol ON pol.po_id = po.po_id
WHERE po.status IN ('CONFIRMED', 'RECEIVED')
ON CONFLICT (idempotency_key) DO NOTHING;

-- 3.2 Sales issues (OUT)
INSERT INTO e2e_material.stock_ledger
    (biz_type, biz_no, material_id, warehouse_id, direction, qty, unit_price, idempotency_key)
VALUES
    ('SALES_OUT', 'SO-2024-0001', 'MAT-001', 'WH-001', 'OUT', 120, 12.50, 'SALES_OUT:SO-2024-0001:MAT-001'),
    ('SALES_OUT', 'SO-2024-0001', 'MAT-002', 'WH-001', 'OUT', 400, 3.20,  'SALES_OUT:SO-2024-0001:MAT-002'),
    ('SALES_OUT', 'SO-2024-0002', 'MAT-003', 'WH-001', 'OUT', 100, 8.00,  'SALES_OUT:SO-2024-0002:MAT-003')
ON CONFLICT (idempotency_key) DO NOTHING;

-- 3.3 Rebuild stock_balance from ledger (single source of truth)
INSERT INTO e2e_material.stock_balance (material_id, warehouse_id, on_hand_qty, updated_at)
SELECT
    material_id,
    warehouse_id,
    SUM(CASE WHEN direction = 'IN' THEN qty ELSE -qty END),
    now()
FROM e2e_material.stock_ledger
GROUP BY material_id, warehouse_id
ON CONFLICT (material_id, warehouse_id)
DO UPDATE SET
    on_hand_qty = EXCLUDED.on_hand_qty,
    updated_at  = EXCLUDED.updated_at;

-- ---------------------------------------------------------------------------
-- 4. Balance assertions (G1: ledger balance checkable)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    v_ledger_net   NUMERIC(18, 4);
    v_balance_sum  NUMERIC(18, 4);
    v_neg_count    INTEGER;
    v_po_in_sum    NUMERIC(18, 4);
    v_ledger_in_sum NUMERIC(18, 4);
BEGIN
    -- 4.1 Ledger net must equal balance sum
    SELECT COALESCE(SUM(CASE WHEN direction = 'IN' THEN qty ELSE -qty END), 0)
      INTO v_ledger_net
      FROM e2e_material.stock_ledger;

    SELECT COALESCE(SUM(on_hand_qty), 0)
      INTO v_balance_sum
      FROM e2e_material.stock_balance;

    IF v_ledger_net <> v_balance_sum THEN
        RAISE EXCEPTION 'BALANCE MISMATCH: ledger_net=% balance_sum=%', v_ledger_net, v_balance_sum;
    END IF;

    -- 4.2 No negative on-hand
    SELECT COUNT(*) INTO v_neg_count
      FROM e2e_material.stock_balance
     WHERE on_hand_qty < 0;

    IF v_neg_count > 0 THEN
        RAISE EXCEPTION 'NEGATIVE STOCK: % rows', v_neg_count;
    END IF;

    -- 4.3 Purchase IN ledger qty must equal confirmed PO line qty
    SELECT COALESCE(SUM(qty), 0)
      INTO v_po_in_sum
      FROM e2e_material.purchase_order_line pol
      JOIN e2e_material.purchase_order po ON po.po_id = pol.po_id
     WHERE po.status IN ('CONFIRMED', 'RECEIVED');

    SELECT COALESCE(SUM(qty), 0)
      INTO v_ledger_in_sum
      FROM e2e_material.stock_ledger
     WHERE biz_type = 'PURCHASE_IN';

    IF v_po_in_sum <> v_ledger_in_sum THEN
        RAISE EXCEPTION 'PURCHASE MISMATCH: po_qty=% ledger_in_qty=%', v_po_in_sum, v_ledger_in_sum;
    END IF;

    RAISE NOTICE 'VERIFY-PASS: T-X3-e2e-material (ledger_net=%, balance_sum=%)', v_ledger_net, v_balance_sum;
END $$;

COMMIT;
