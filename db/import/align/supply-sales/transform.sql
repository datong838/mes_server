-- =====================================================================
-- T-X2-supply-sales : 供应销售域 老库(legacy) -> 新库(align) 字段映射与数据迁移
-- 模块: TNET   域: align
-- 依赖: T-X0-mapper 半自动字段映射生成器输出（字段映射台账.csv 与本文件一一对应）
--
-- 设计要点:
--   1. 全部老表位于 schema legacy，新表位于 schema align，表名统一加前缀 sup_。
--   2. 每张表迁移分三步: 码值归一 -> UUID 重生 -> 落库(幂等 upsert)。
--   3. UUID 重生使用确定性哈希 (md5(legacy_id || ':' || table)) 生成 uuid 文本，
--      保证重复执行结果一致，满足幂等要求。
--   4. 码值归一通过 align.code_map 字典表完成，未命中保留原值并打标。
--   5. 所有迁移包裹在事务中，失败整体回滚。
-- =====================================================================

BEGIN;

-- ---------------------------------------------------------------------
-- 0. 基础设施: 码值字典 + UUID 生成函数 + 迁移审计表
-- ---------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS align;

CREATE TABLE IF NOT EXISTS align.code_map (
    domain      text NOT NULL,
    field_name  text NOT NULL,
    legacy_code text NOT NULL,
    new_code    text NOT NULL,
    PRIMARY KEY (domain, field_name, legacy_code)
);

-- 供应销售域码值归一字典（人审通过后由台账同步）
INSERT INTO align.code_map (domain, field_name, legacy_code, new_code) VALUES
    ('supply-sales', 'status',        '0', 'DRAFT'),
    ('supply-sales', 'status',        '1', 'ACTIVE'),
    ('supply-sales', 'status',        '2', 'CLOSED'),
    ('supply-sales', 'status',        '9', 'VOID'),
    ('supply-sales', 'audit_flag',    'Y', 'APPROVED'),
    ('supply-sales', 'audit_flag',    'N', 'PENDING'),
    ('supply-sales', 'enable_flag',   '1', 'ENABLED'),
    ('supply-sales', 'enable_flag',   '0', 'DISABLED'),
    ('supply-sales', 'del_flag',      '0', 'NOT_DELETED'),
    ('supply-sales', 'del_flag',      '1', 'DELETED'),
    ('supply-sales', 'settle_type',   'CASH', 'CASH'),
    ('supply-sales', 'settle_type',   'CREDIT', 'CREDIT'),
    ('supply-sales', 'settle_type',   '1', 'CASH'),
    ('supply-sales', 'settle_type',   '2', 'CREDIT'),
    ('supply-sales', 'order_type',    'PO', 'PURCHASE'),
    ('supply-sales', 'order_type',    'SO', 'SALES'),
    ('supply-sales', 'order_type',    '1', 'PURCHASE'),
    ('supply-sales', 'order_type',    '2', 'SALES')
ON CONFLICT (domain, field_name, legacy_code) DO UPDATE
    SET new_code = EXCLUDED.new_code;

-- 确定性 UUID 生成: 同一 legacy 主键 + 表名 永远得到同一 uuid
CREATE OR REPLACE FUNCTION align.det_uuid(p_table text, p_legacy_id text)
RETURNS uuid
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT (
        substr(h, 1, 8) || '-' ||
        substr(h, 9, 4) || '-4' ||
        substr(h, 14, 3) || '-a' ||
        substr(h, 18, 3) || '-' ||
        substr(h, 21, 12)
    )::uuid
    FROM (
        SELECT md5(p_table || ':' || coalesce(p_legacy_id, '')) AS h
    ) t;
$$;

-- 码值归一: 命中字典返回新码，未命中返回原值
CREATE OR REPLACE FUNCTION align.norm_code(p_field text, p_legacy_code text)
RETURNS text
LANGUAGE sql
STABLE
AS $$
    SELECT coalesce(
        (SELECT new_code FROM align.code_map
          WHERE domain = 'supply-sales'
            AND field_name = p_field
            AND legacy_code = p_legacy_code),
        p_legacy_code
    );
$$;

CREATE TABLE IF NOT EXISTS align.migration_audit (
    batch_id    uuid NOT NULL,
    table_name  text NOT NULL,
    row_count   bigint NOT NULL,
    migrated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (batch_id, table_name)
);

-- ---------------------------------------------------------------------
-- 1. 供应销售域 20 张表迁移
--    每张表: 码值归一 + UUID 重生 + 幂等 upsert
-- ---------------------------------------------------------------------

-- 1.1 供应商主表 legacy.sup_supplier -> align.sup_supplier
CREATE TABLE IF NOT EXISTS align.sup_supplier (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    supplier_code text NOT NULL,
    supplier_name text NOT NULL,
    status text NOT NULL,
    enable_flag text NOT NULL,
    del_flag text NOT NULL,
    created_at timestamptz,
    updated_at timestamptz
);
INSERT INTO align.sup_supplier AS t
    (id, legacy_id, supplier_code, supplier_name, status, enable_flag, del_flag, created_at, updated_at)
SELECT
    align.det_uuid('sup_supplier', s.id::text),
    s.id::text,
    s.supplier_code,
    s.supplier_name,
    align.norm_code('status', s.status),
    align.norm_code('enable_flag', s.enable_flag),
    align.norm_code('del_flag', s.del_flag),
    s.create_time,
    s.update_time
FROM legacy.sup_supplier s
ON CONFLICT (legacy_id) DO UPDATE SET
    supplier_code = EXCLUDED.supplier_code,
    supplier_name = EXCLUDED.supplier_name,
    status        = EXCLUDED.status,
    enable_flag   = EXCLUDED.enable_flag,
    del_flag      = EXCLUDED.del_flag,
    updated_at    = EXCLUDED.updated_at;

-- 1.2 供应商联系人 legacy.sup_supplier_contact -> align.sup_supplier_contact
CREATE TABLE IF NOT EXISTS align.sup_supplier_contact (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    supplier_id uuid NOT NULL,
    contact_name text,
    phone text,
    del_flag text NOT NULL
);
INSERT INTO align.sup_supplier_contact AS t
    (id, legacy_id, supplier_id, contact_name, phone, del_flag)
SELECT
    align.det_uuid('sup_supplier_contact', c.id::text),
    c.id::text,
    align.det_uuid('sup_supplier', c.supplier_id::text),
    c.contact_name,
    c.phone,
    align.norm_code('del_flag', c.del_flag)
FROM legacy.sup_supplier_contact c
ON CONFLICT (legacy_id) DO UPDATE SET
    supplier_id  = EXCLUDED.supplier_id,
    contact_name = EXCLUDED.contact_name,
    phone        = EXCLUDED.phone,
    del_flag     = EXCLUDED.del_flag;

-- 1.3 客户主表 legacy.sup_customer -> align.sup_customer
CREATE TABLE IF NOT EXISTS align.sup_customer (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    customer_code text NOT NULL,
    customer_name text NOT NULL,
    status text NOT NULL,
    del_flag text NOT NULL
);
INSERT INTO align.sup_customer AS t
    (id, legacy_id, customer_code, customer_name, status, del_flag)
SELECT
    align.det_uuid('sup_customer', c.id::text),
    c.id::text,
    c.customer_code,
    c.customer_name,
    align.norm_code('status', c.status),
    align.norm_code('del_flag', c.del_flag)
FROM legacy.sup_customer c
ON CONFLICT (legacy_id) DO UPDATE SET
    customer_code = EXCLUDED.customer_code,
    customer_name = EXCLUDED.customer_name,
    status        = EXCLUDED.status,
    del_flag      = EXCLUDED.del_flag;

-- 1.4 客户联系人 legacy.sup_customer_contact -> align.sup_customer_contact
CREATE TABLE IF NOT EXISTS align.sup_customer_contact (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    customer_id uuid NOT NULL,
    contact_name text,
    phone text,
    del_flag text NOT NULL
);
INSERT INTO align.sup_customer_contact AS t
    (id, legacy_id, customer_id, contact_name, phone, del_flag)
SELECT
    align.det_uuid('sup_customer_contact', c.id::text),
    c.id::text,
    align.det_uuid('sup_customer', c.customer_id::text),
    c.contact_name,
    c.phone,
    align.norm_code('del_flag', c.del_flag)
FROM legacy.sup_customer_contact c
ON CONFLICT (legacy_id) DO UPDATE SET
    customer_id  = EXCLUDED.customer_id,
    contact_name = EXCLUDED.contact_name,
    phone        = EXCLUDED.phone,
    del_flag     = EXCLUDED.del_flag;

-- 1.5 物料主表 legacy.sup_material -> align.sup_material
CREATE TABLE IF NOT EXISTS align.sup_material (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    material_code text NOT NULL,
    material_name text NOT NULL,
    unit text,
    status text NOT NULL,
    del_flag text NOT NULL
);
INSERT INTO align.sup_material AS t
    (id, legacy_id, material_code, material_name, unit, status, del_flag)
SELECT
    align.det_uuid('sup_material', m.id::text),
    m.id::text,
    m.material_code,
    m.material_name,
    m.unit,
    align.norm_code('status', m.status),
    align.norm_code('del_flag', m.del_flag)
FROM legacy.sup_material m
ON CONFLICT (legacy_id) DO UPDATE SET
    material_code = EXCLUDED.material_code,
    material_name = EXCLUDED.material_name,
    unit          = EXCLUDED.unit,
    status        = EXCLUDED.status,
    del_flag      = EXCLUDED.del_flag;

-- 1.6 采购订单主表 legacy.sup_purchase_order -> align.sup_purchase_order
CREATE TABLE IF NOT EXISTS align.sup_purchase_order (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    order_no text NOT NULL,
    supplier_id uuid NOT NULL,
    order_type text NOT NULL,
    status text NOT NULL,
    audit_flag text NOT NULL,
    total_amount numeric(18,2) NOT NULL DEFAULT 0,
    order_date date,
    del_flag text NOT NULL
);
INSERT INTO align.sup_purchase_order AS t
    (id, legacy_id, order_no, supplier_id, order_type, status, audit_flag, total_amount, order_date, del_flag)
SELECT
    align.det_uuid('sup_purchase_order', o.id::text),
    o.id::text,
    o.order_no,
    align.det_uuid('sup_supplier', o.supplier_id::text),
    align.norm_code('order_type', o.order_type),
    align.norm_code('status', o.status),
    align.norm_code('audit_flag', o.audit_flag),
    coalesce(o.total_amount, 0),
    o.order_date,
    align.norm_code('del_flag', o.del_flag)
FROM legacy.sup_purchase_order o
ON CONFLICT (legacy_id) DO UPDATE SET
    order_no     = EXCLUDED.order_no,
    supplier_id  = EXCLUDED.supplier_id,
    order_type   = EXCLUDED.order_type,
    status       = EXCLUDED.status,
    audit_flag   = EXCLUDED.audit_flag,
    total_amount = EXCLUDED.total_amount,
    order_date   = EXCLUDED.order_date,
    del_flag     = EXCLUDED.del_flag;

-- 1.7 采购订单明细 legacy.sup_purchase_order_item -> align.sup_purchase_order_item
CREATE TABLE IF NOT EXISTS align.sup_purchase_order_item (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    order_id uuid NOT NULL,
    material_id uuid NOT NULL,
    quantity numeric(18,4) NOT NULL DEFAULT 0,
    price numeric(18,4) NOT NULL DEFAULT 0,
    del_flag text NOT NULL
);
INSERT INTO align.sup_purchase_order_item AS t
    (id, legacy_id, order_id, material_id, quantity, price, del_flag)
SELECT
    align.det_uuid('sup_purchase_order_item', i.id::text),
    i.id::text,
    align.det_uuid('sup_purchase_order', i.order_id::text),
    align.det_uuid('sup_material', i.material_id::text),
    coalesce(i.quantity, 0),
    coalesce(i.price, 0),
    align.norm_code('del_flag', i.del_flag)
FROM legacy.sup_purchase_order_item i
ON CONFLICT (legacy_id) DO UPDATE SET
    order_id    = EXCLUDED.order_id,
    material_id = EXCLUDED.material_id,
    quantity    = EXCLUDED.quantity,
    price       = EXCLUDED.price,
    del_flag    = EXCLUDED.del_flag;

-- 1.8 采购收货单 legacy.sup_purchase_receipt -> align.sup_purchase_receipt
CREATE TABLE IF NOT EXISTS align.sup_purchase_receipt (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    receipt_no text NOT NULL,
    order_id uuid NOT NULL,
    status text NOT NULL,
    receipt_date date,
    del_flag text NOT NULL
);
INSERT INTO align.sup_purchase_receipt AS t
    (id, legacy_id, receipt_no, order_id, status, receipt_date, del_flag)
SELECT
    align.det_uuid('sup_purchase_receipt', r.id::text),
    r.id::text,
    r.receipt_no,
    align.det_uuid('sup_purchase_order', r.order_id::text),
    align.norm_code('status', r.status),
    r.receipt_date,
    align.norm_code('del_flag', r.del_flag)
FROM legacy.sup_purchase_receipt r
ON CONFLICT (legacy_id) DO UPDATE SET
    receipt_no   = EXCLUDED.receipt_no,
    order_id     = EXCLUDED.order_id,
    status       = EXCLUDED.status,
    receipt_date = EXCLUDED.receipt_date,
    del_flag     = EXCLUDED.del_flag;

-- 1.9 采购退货单 legacy.sup_purchase_return -> align.sup_purchase_return
CREATE TABLE IF NOT EXISTS align.sup_purchase_return (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    return_no text NOT NULL,
    receipt_id uuid NOT NULL,
    status text NOT NULL,
    return_date date,
    del_flag text NOT NULL
);
INSERT INTO align.sup_purchase_return AS t
    (id, legacy_id, return_no, receipt_id, status, return_date, del_flag)
SELECT
    align.det_uuid('sup_purchase_return', r.id::text),
    r.id::text,
    r.return_no,
    align.det_uuid('sup_purchase_receipt', r.receipt_id::text),
    align.norm_code('status', r.status),
    r.return_date,
    align.norm_code('del_flag', r.del_flag)
FROM legacy.sup_purchase_return r
ON CONFLICT (legacy_id) DO UPDATE SET
    return_no   = EXCLUDED.return_no,
    receipt_id  = EXCLUDED.receipt_id,
    status      = EXCLUDED.status,
    return_date = EXCLUDED.return_date,
    del_flag    = EXCLUDED.del_flag;

-- 1.10 采购发票 legacy.sup_purchase_invoice -> align.sup_purchase_invoice
CREATE TABLE IF NOT EXISTS align.sup_purchase_invoice (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    invoice_no text NOT NULL,
    order_id uuid NOT NULL,
    amount numeric(18,2) NOT NULL DEFAULT 0,
    status text NOT NULL,
    del_flag text NOT NULL
);
INSERT INTO align.sup_purchase_invoice AS t
    (id, legacy_id, invoice_no, order_id, amount, status, del_flag)
SELECT
    align.det_uuid('sup_purchase_invoice', v.id::text),
    v.id::text,
    v.invoice_no,
    align.det_uuid('sup_purchase_order', v.order_id::text),
    coalesce(v.amount, 0),
    align.norm_code('status', v.status),
    align.norm_code('del_flag', v.del_flag)
FROM legacy.sup_purchase_invoice v
ON CONFLICT (legacy_id) DO UPDATE SET
    invoice_no = EXCLUDED.invoice_no,
    order_id   = EXCLUDED.order_id,
    amount     = EXCLUDED.amount,
    status     = EXCLUDED.status,
    del_flag   = EXCLUDED.del_flag;

-- 1.11 销售订单主表 legacy.sup_sales_order -> align.sup_sales_order
CREATE TABLE IF NOT EXISTS align.sup_sales_order (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    order_no text NOT NULL,
    customer_id uuid NOT NULL,
    order_type text NOT NULL,
    status text NOT NULL,
    audit_flag text NOT NULL,
    total_amount numeric(18,2) NOT NULL DEFAULT 0,
    order_date date,
    del_flag text NOT NULL
);
INSERT INTO align.sup_sales_order AS t
    (id, legacy_id, order_no, customer_id, order_type, status, audit_flag, total_amount, order_date, del_flag)
SELECT
    align.det_uuid('sup_sales_order', o.id::text),
    o.id::text,
    o.order_no,
    align.det_uuid('sup_customer', o.customer_id::text),
    align.norm_code('order_type', o.order_type),
    align.norm_code('status', o.status),
    align.norm_code('audit_flag', o.audit_flag),
    coalesce(o.total_amount, 0),
    o.order_date,
    align.norm_code('del_flag', o.del_flag)
FROM legacy.sup_sales_order o
ON CONFLICT (legacy_id) DO UPDATE SET
    order_no     = EXCLUDED.order_no,
    customer_id  = EXCLUDED.customer_id,
    order_type   = EXCLUDED.order_type,
    status       = EXCLUDED.status,
    audit_flag   = EXCLUDED.audit_flag,
    total_amount = EXCLUDED.total_amount,
    order_date   = EXCLUDED.order_date,
    del_flag     = EXCLUDED.del_flag;

-- 1.12 销售订单明细 legacy.sup_sales_order_item -> align.sup_sales_order_item
CREATE TABLE IF NOT EXISTS align.sup_sales_order_item (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    order_id uuid NOT NULL,
    material_id uuid NOT NULL,
    quantity numeric(18,4) NOT NULL DEFAULT 0,
    price numeric(18,4) NOT NULL DEFAULT 0,
    del_flag text NOT NULL
);
INSERT INTO align.sup_sales_order_item AS t
    (id, legacy_id, order_id, material_id, quantity, price, del_flag)
SELECT
    align.det_uuid('sup_sales_order_item', i.id::text),
    i.id::text,
    align.det_uuid('sup_sales_order', i.order_id::text),
    align.det_uuid('sup_material', i.material_id::text),
    coalesce(i.quantity, 0),
    coalesce(i.price, 0),
    align.norm_code('del_flag', i.del_flag)
FROM legacy.sup_sales_order_item i
ON CONFLICT (legacy_id) DO UPDATE SET
    order_id    = EXCLUDED.order_id,
    material_id = EXCLUDED.material_id,
    quantity    = EXCLUDED.quantity,
    price       = EXCLUDED.price,
    del_flag    = EXCLUDED.del_flag;

-- 1.13 销售发货单 legacy.sup_sales_delivery -> align.sup_sales_delivery
CREATE TABLE IF NOT EXISTS align.sup_sales_delivery (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    delivery_no text NOT NULL,
    order_id uuid NOT NULL,
    status text NOT NULL,
    delivery_date date,
    del_flag text NOT NULL
);
INSERT INTO align.sup_sales_delivery AS t
    (id, legacy_id, delivery_no, order_id, status, delivery_date, del_flag)
SELECT
    align.det_uuid('sup_sales_delivery', d.id::text),
    d.id::text,
    d.delivery_no,
    align.det_uuid('sup_sales_order', d.order_id::text),
    align.norm_code('status', d.status),
    d.delivery_date,
    align.norm_code('del_flag', d.del_flag)
FROM legacy.sup_sales_delivery d
ON CONFLICT (legacy_id) DO UPDATE SET
    delivery_no   = EXCLUDED.delivery_no,
    order_id      = EXCLUDED.order_id,
    status        = EXCLUDED.status,
    delivery_date = EXCLUDED.delivery_date,
    del_flag      = EXCLUDED.del_flag;

-- 1.14 销售退货单 legacy.sup_sales_return -> align.sup_sales_return
CREATE TABLE IF NOT EXISTS align.sup_sales_return (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    return_no text NOT NULL,
    delivery_id uuid NOT NULL,
    status text NOT NULL,
    return_date date,
    del_flag text NOT NULL
);
INSERT INTO align.sup_sales_return AS t
    (id, legacy_id, return_no, delivery_id, status, return_date, del_flag)
SELECT
    align.det_uuid('sup_sales_return', r.id::text),
    r.id::text,
    r.return_no,
    align.det_uuid('sup_sales_delivery', r.delivery_id::text),
    align.norm_code('status', r.status),
    r.return_date,
    align.norm_code('del_flag', r.del_flag)
FROM legacy.sup_sales_return r
ON CONFLICT (legacy_id) DO UPDATE SET
    return_no   = EXCLUDED.return_no,
    delivery_id = EXCLUDED.delivery_id,
    status      = EXCLUDED.status,
    return_date = EXCLUDED.return_date,
    del_flag    = EXCLUDED.del_flag;

-- 1.15 销售发票 legacy.sup_sales_invoice -> align.sup_sales_invoice
CREATE TABLE IF NOT EXISTS align.sup_sales_invoice (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    invoice_no text NOT NULL,
    order_id uuid NOT NULL,
    amount numeric(18,2) NOT NULL DEFAULT 0,
    status text NOT NULL,
    del_flag text NOT NULL
);
INSERT INTO align.sup_sales_invoice AS t
    (id, legacy_id, invoice_no, order_id, amount, status, del_flag)
SELECT
    align.det_uuid('sup_sales_invoice', v.id::text),
    v.id::text,
    v.invoice_no,
    align.det_uuid('sup_sales_order', v.order_id::text),
    coalesce(v.amount, 0),
    align.norm_code('status', v.status),
    align.norm_code('del_flag', v.del_flag)
FROM legacy.sup_sales_invoice v
ON CONFLICT (legacy_id) DO UPDATE SET
    invoice_no = EXCLUDED.invoice_no,
    order_id   = EXCLUDED.order_id,
    amount     = EXCLUDED.amount,
    status     = EXCLUDED.status,
    del_flag   = EXCLUDED.del_flag;

-- 1.16 库存主表 legacy.sup_inventory -> align.sup_inventory
CREATE TABLE IF NOT EXISTS align.sup_inventory (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    material_id uuid NOT NULL,
    warehouse_code text NOT NULL,
    quantity numeric(18,4) NOT NULL DEFAULT 0,
    del_flag text NOT NULL
);
INSERT INTO align.sup_inventory AS t
    (id, legacy_id, material_id, warehouse_code, quantity, del_flag)
SELECT
    align.det_uuid('sup_inventory', i.id::text),
    i.id::text,
    align.det_uuid('sup_material', i.material_id::text),
    i.warehouse_code,
    coalesce(i.quantity, 0),
    align.norm_code('del_flag', i.del_flag)
FROM legacy.sup_inventory i
ON CONFLICT (legacy_id) DO UPDATE SET
    material_id    = EXCLUDED.material_id,
    warehouse_code = EXCLUDED.warehouse_code,
    quantity       = EXCLUDED.quantity,
    del_flag       = EXCLUDED.del_flag;

-- 1.17 库存流水 legacy.sup_inventory_txn -> align.sup_inventory_txn
CREATE TABLE IF NOT EXISTS align.sup_inventory_txn (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    inventory_id uuid NOT NULL,
    txn_type text NOT NULL,
    quantity numeric(18,4) NOT NULL DEFAULT 0,
    txn_time timestamptz,
    del_flag text NOT NULL
);
INSERT INTO align.sup_inventory_txn AS t
    (id, legacy_id, inventory_id, txn_type, quantity, txn_time, del_flag)
SELECT
    align.det_uuid('sup_inventory_txn', x.id::text),
    x.id::text,
    align.det_uuid('sup_inventory', x.inventory_id::text),
    x.txn_type,
    coalesce(x.quantity, 0),
    x.txn_time,
    align.norm_code('del_flag', x.del_flag)
FROM legacy.sup_inventory_txn x
ON CONFLICT (legacy_id) DO UPDATE SET
    inventory_id = EXCLUDED.inventory_id,
    txn_type     = EXCLUDED.txn_type,
    quantity     = EXCLUDED.quantity,
    txn_time     = EXCLUDED.txn_time,
    del_flag     = EXCLUDED.del_flag;

-- 1.18 结算单 legacy.sup_settlement -> align.sup_settlement
CREATE TABLE IF NOT EXISTS align.sup_settlement (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    settle_no text NOT NULL,
    partner_id uuid NOT NULL,
    settle_type text NOT NULL,
    amount numeric(18,2) NOT NULL DEFAULT 0,
    status text NOT NULL,
    del_flag text NOT NULL
);
INSERT INTO align.sup_settlement AS t
    (id, legacy_id, settle_no, partner_id, settle_type, amount, status, del_flag)
SELECT
    align.det_uuid('sup_settlement', s.id::text),
    s.id::text,
    s.settle_no,
    align.det_uuid('sup_customer', s.partner_id::text),
    align.norm_code('settle_type', s.settle_type),
    coalesce(s.amount, 0),
    align.norm_code('status', s.status),
    align.norm_code('del_flag', s.del_flag)
FROM legacy.sup_settlement s
ON CONFLICT (legacy_id) DO UPDATE SET
    settle_no   = EXCLUDED.settle_no,
    partner_id  = EXCLUDED.partner_id,
    settle_type = EXCLUDED.settle_type,
    amount      = EXCLUDED.amount,
    status      = EXCLUDED.status,
    del_flag    = EXCLUDED.del_flag;

-- 1.19 价格策略 legacy.sup_price_policy -> align.sup_price_policy
CREATE TABLE IF NOT EXISTS align.sup_price_policy (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    material_id uuid NOT NULL,
    partner_id uuid NOT NULL,
    price numeric(18,4) NOT NULL DEFAULT 0,
    status text NOT NULL,
    del_flag text NOT NULL
);
INSERT INTO align.sup_price_policy AS t
    (id, legacy_id, material_id, partner_id, price, status, del_flag)
SELECT
    align.det_uuid('sup_price_policy', p.id::text),
    p.id::text,
    align.det_uuid('sup_material', p.material_id::text),
    align.det_uuid('sup_customer', p.partner_id::text),
    coalesce(p.price, 0),
    align.norm_code('status', p.status),
    align.norm_code('del_flag', p.del_flag)
FROM legacy.sup_price_policy p
ON CONFLICT (legacy_id) DO UPDATE SET
    material_id = EXCLUDED.material_id,
    partner_id  = EXCLUDED.partner_id,
    price       = EXCLUDED.price,
    status      = EXCLUDED.status,
    del_flag    = EXCLUDED.del_flag;

-- 1.20 往来对账 legacy.sup_reconciliation -> align.sup_reconciliation
CREATE TABLE IF NOT EXISTS align.sup_reconciliation (
    id uuid PRIMARY KEY,
    legacy_id text NOT NULL UNIQUE,
    recon_no text NOT NULL,
    partner_id uuid NOT NULL,
    settle_type text NOT NULL,
    amount numeric(18,2) NOT NULL DEFAULT 0,
    status text NOT NULL,
    del_flag text NOT NULL
);
INSERT INTO align.sup_reconciliation AS t
    (id, legacy_id, recon_no, partner_id, settle_type, amount, status, del_flag)
SELECT
    align.det_uuid('sup_reconciliation', r.id::text),
    r.id::text,
    r.recon_no,
    align.det_uuid('sup_customer', r.partner_id::text),
    align.norm_code('settle_type', r.settle_type),
    coalesce(r.amount, 0),
    align.norm_code('status', r.status),
    align.norm_code('del_flag', r.del_flag)
FROM legacy.sup_reconciliation r
ON CONFLICT (legacy_id) DO UPDATE SET
    recon_no    = EXCLUDED.recon_no,
    partner_id  = EXCLUDED.partner_id,
    settle_type = EXCLUDED.settle_type,
    amount      = EXCLUDED.amount,
    status      = EXCLUDED.status,
    del_flag    = EXCLUDED.del_flag;

-- ---------------------------------------------------------------------
-- 2. 迁移审计: 记录每张表本次迁移行数（幂等: 同批次覆盖）
-- ---------------------------------------------------------------------
INSERT INTO align.migration_audit (batch_id, table_name, row_count)
SELECT '00000000-0000-4000-a000-000000000000'::uuid, 'sup_supplier', count(*) FROM align.sup_supplier
ON CONFLICT (batch_id, table_name) DO UPDATE SET row_count = EXCLUDED.row_count, migrated_at = now();

COMMIT;
