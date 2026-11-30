-- T-X2-inventory-quality
-- 库存质量域（TNET / align）老库 -> 新库 迁移脚本
-- 依赖：T-X0-mapper 半自动字段映射生成器输出（字段映射台账.csv 与本脚本一一对应）
-- 约定：
--   1) 老库 schema 固定为 legacy，新库 schema 固定为 tnet。
--   2) 所有主键/外键 UUID 由 legacy.uuid_map 统一重生，保证跨表引用一致。
--   3) 码值归一通过 legacy.code_norm 映射表完成，未命中时保留原值并记录到 legacy.norm_miss。
--   4) 脚本幂等：可重复执行，先清空目标域再装载。

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 基础设施：UUID 重生表 + 码值归一表 + 未命中记录表
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS tnet;
CREATE SCHEMA IF NOT EXISTS legacy;

CREATE TABLE IF NOT EXISTS legacy.uuid_map (
    domain      text NOT NULL,
    table_name  text NOT NULL,
    old_id      text NOT NULL,
    new_id      uuid NOT NULL,
    PRIMARY KEY (domain, table_name, old_id)
);

CREATE TABLE IF NOT EXISTS legacy.code_norm (
    domain      text NOT NULL,
    field_name  text NOT NULL,
    old_code    text NOT NULL,
    new_code    text NOT NULL,
    PRIMARY KEY (domain, field_name, old_code)
);

CREATE TABLE IF NOT EXISTS legacy.norm_miss (
    domain      text NOT NULL,
    table_name  text NOT NULL,
    field_name  text NOT NULL,
    old_code    text NOT NULL,
    seen_at     timestamptz NOT NULL DEFAULT now()
);

-- UUID 重生：确定性（md5）保证多次执行结果一致
CREATE OR REPLACE FUNCTION legacy.rebirth_uuid(p_domain text, p_table text, p_old_id text)
RETURNS uuid
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT md5(p_domain || '|' || p_table || '|' || p_old_id)::uuid;
$$;

-- 码值归一：命中返回新码，未命中记录并返回原值
CREATE OR REPLACE FUNCTION legacy.norm_code(p_domain text, p_table text, p_field text, p_old text)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
    v_new text;
BEGIN
    IF p_old IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT new_code INTO v_new
      FROM legacy.code_norm
     WHERE domain = p_domain AND field_name = p_field AND old_code = p_old;
    IF v_new IS NULL THEN
        INSERT INTO legacy.norm_miss(domain, table_name, field_name, old_code)
        VALUES (p_domain, p_table, p_field, p_old)
        ON CONFLICT DO NOTHING;
        RETURN p_old;
    END IF;
    RETURN v_new;
END;
$$;

-- ---------------------------------------------------------------------------
-- 1. 码值归一字典（库存质量域）
-- ---------------------------------------------------------------------------
INSERT INTO legacy.code_norm(domain, field_name, old_code, new_code) VALUES
    ('inventory-quality', 'quality_status', '0', 'PENDING'),
    ('inventory-quality', 'quality_status', '1', 'QUALIFIED'),
    ('inventory-quality', 'quality_status', '2', 'UNQUALIFIED'),
    ('inventory-quality', 'quality_status', '3', 'HOLD'),
    ('inventory-quality', 'quality_status', '9', 'SCRAPPED'),
    ('inventory-quality', 'inspect_result', 'P', 'PASS'),
    ('inventory-quality', 'inspect_result', 'F', 'FAIL'),
    ('inventory-quality', 'inspect_result', 'N', 'NA'),
    ('inventory-quality', 'stock_type', 'A', 'AVAILABLE'),
    ('inventory-quality', 'stock_type', 'Q', 'QUALITY_HOLD'),
    ('inventory-quality', 'stock_type', 'B', 'BLOCKED'),
    ('inventory-quality', 'stock_type', 'S', 'SCRAP'),
    ('inventory-quality', 'unit', 'KG', 'KGM'),
    ('inventory-quality', 'unit', 'PCS', 'EA'),
    ('inventory-quality', 'unit', 'M', 'MTR'),
    ('inventory-quality', 'unit', 'L', 'LTR'),
    ('inventory-quality', 'yes_no', 'Y', 'true'),
    ('inventory-quality', 'yes_no', 'N', 'false'),
    ('inventory-quality', 'yes_no', '1', 'true'),
    ('inventory-quality', 'yes_no', '0', 'false')
ON CONFLICT (domain, field_name, old_code) DO UPDATE SET new_code = EXCLUDED.new_code;

-- ---------------------------------------------------------------------------
-- 2. 目标表（22 张，库存质量域）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tnet.iq_warehouse (
    id uuid PRIMARY KEY, code text NOT NULL, name text NOT NULL,
    site_id uuid, is_active boolean NOT NULL DEFAULT true, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_location (
    id uuid PRIMARY KEY, warehouse_id uuid NOT NULL, code text NOT NULL, name text NOT NULL,
    loc_type text, is_active boolean NOT NULL DEFAULT true, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_material (
    id uuid PRIMARY KEY, code text NOT NULL, name text NOT NULL, spec text,
    base_unit text, is_batch_managed boolean NOT NULL DEFAULT false, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_supplier (
    id uuid PRIMARY KEY, code text NOT NULL, name text NOT NULL,
    is_active boolean NOT NULL DEFAULT true, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_customer (
    id uuid PRIMARY KEY, code text NOT NULL, name text NOT NULL,
    is_active boolean NOT NULL DEFAULT true, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_lot (
    id uuid PRIMARY KEY, material_id uuid NOT NULL, lot_no text NOT NULL,
    supplier_id uuid, produced_at timestamptz, expired_at timestamptz, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_stock (
    id uuid PRIMARY KEY, material_id uuid NOT NULL, location_id uuid NOT NULL, lot_id uuid,
    qty numeric(20,6) NOT NULL DEFAULT 0, unit text, stock_type text NOT NULL, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_stock_txn (
    id uuid PRIMARY KEY, stock_id uuid NOT NULL, txn_type text NOT NULL,
    qty numeric(20,6) NOT NULL, occurred_at timestamptz NOT NULL, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_inspection_plan (
    id uuid PRIMARY KEY, code text NOT NULL, name text NOT NULL, material_id uuid,
    is_active boolean NOT NULL DEFAULT true, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_inspection_item (
    id uuid PRIMARY KEY, plan_id uuid NOT NULL, seq_no int NOT NULL, item_name text NOT NULL,
    unit text, lower_limit numeric(20,6), upper_limit numeric(20,6), src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_inspection_order (
    id uuid PRIMARY KEY, code text NOT NULL, plan_id uuid, lot_id uuid,
    inspect_result text, inspected_at timestamptz, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_inspection_result (
    id uuid PRIMARY KEY, order_id uuid NOT NULL, item_id uuid NOT NULL,
    measured numeric(20,6), inspect_result text, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_quality_status (
    id uuid PRIMARY KEY, stock_id uuid NOT NULL, quality_status text NOT NULL,
    changed_at timestamptz NOT NULL, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_hold_order (
    id uuid PRIMARY KEY, code text NOT NULL, stock_id uuid NOT NULL,
    reason text, released_at timestamptz, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_scrap_order (
    id uuid PRIMARY KEY, code text NOT NULL, stock_id uuid NOT NULL,
    qty numeric(20,6) NOT NULL, reason text, scrapped_at timestamptz, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_nonconformance (
    id uuid PRIMARY KEY, code text NOT NULL, lot_id uuid, description text,
    quality_status text, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_capa (
    id uuid PRIMARY KEY, nonconformance_id uuid NOT NULL, action text NOT NULL,
    due_at timestamptz, closed_at timestamptz, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_sample (
    id uuid PRIMARY KEY, order_id uuid NOT NULL, sample_no text NOT NULL,
    qty numeric(20,6) NOT NULL, unit text, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_certificate (
    id uuid PRIMARY KEY, lot_id uuid NOT NULL, cert_no text NOT NULL,
    issued_at timestamptz, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_audit_log (
    id uuid PRIMARY KEY, entity text NOT NULL, entity_id uuid NOT NULL,
    action text NOT NULL, occurred_at timestamptz NOT NULL, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_uom (
    id uuid PRIMARY KEY, code text NOT NULL, name text NOT NULL, src_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS tnet.iq_reason_code (
    id uuid PRIMARY KEY, code text NOT NULL, name text NOT NULL, category text, src_id text NOT NULL
);

-- ---------------------------------------------------------------------------
-- 3. 清空目标域（幂等装载）
-- ---------------------------------------------------------------------------
TRUNCATE TABLE
    tnet.iq_warehouse, tnet.iq_location, tnet.iq_material, tnet.iq_supplier,
    tnet.iq_customer, tnet.iq_lot, tnet.iq_stock, tnet.iq_stock_txn,
    tnet.iq_inspection_plan, tnet.iq_inspection_item, tnet.iq_inspection_order,
    tnet.iq_inspection_result, tnet.iq_quality_status, tnet.iq_hold_order,
    tnet.iq_scrap_order, tnet.iq_nonconformance, tnet.iq_capa, tnet.iq_sample,
    tnet.iq_certificate, tnet.iq_audit_log, tnet.iq_uom, tnet.iq_reason_code;

-- ---------------------------------------------------------------------------
-- 4. 装载（老表 -> 新表，字段映射见 字段映射台账.csv）
-- ---------------------------------------------------------------------------
INSERT INTO tnet.iq_warehouse(id, code, name, site_id, is_active, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_warehouse',w.wh_id),
       w.wh_code, w.wh_name,
       CASE WHEN w.site_id IS NULL THEN NULL
            ELSE legacy.rebirth_uuid('inventory-quality','iq_site',w.site_id) END,
       COALESCE(legacy.norm_code('inventory-quality','iq_warehouse','yes_no',w.enabled)::boolean, true),
       w.wh_id
  FROM legacy.wh_master w;

INSERT INTO tnet.iq_location(id, warehouse_id, code, name, loc_type, is_active, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_location',l.loc_id),
       legacy.rebirth_uuid('inventory-quality','iq_warehouse',l.wh_id),
       l.loc_code, l.loc_name, l.loc_type,
       COALESCE(legacy.norm_code('inventory-quality','iq_location','yes_no',l.enabled)::boolean, true),
       l.loc_id
  FROM legacy.loc_master l;

INSERT INTO tnet.iq_material(id, code, name, spec, base_unit, is_batch_managed, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_material',m.mat_id),
       m.mat_code, m.mat_name, m.mat_spec,
       legacy.norm_code('inventory-quality','iq_material','unit',m.base_uom),
       COALESCE(legacy.norm_code('inventory-quality','iq_material','yes_no',m.batch_flag)::boolean, false),
       m.mat_id
  FROM legacy.mat_master m;

INSERT INTO tnet.iq_supplier(id, code, name, is_active, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_supplier',s.sup_id),
       s.sup_code, s.sup_name,
       COALESCE(legacy.norm_code('inventory-quality','iq_supplier','yes_no',s.enabled)::boolean, true),
       s.sup_id
  FROM legacy.sup_master s;

INSERT INTO tnet.iq_customer(id, code, name, is_active, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_customer',c.cus_id),
       c.cus_code, c.cus_name,
       COALESCE(legacy.norm_code('inventory-quality','iq_customer','yes_no',c.enabled)::boolean, true),
       c.cus_id
  FROM legacy.cus_master c;

INSERT INTO tnet.iq_lot(id, material_id, lot_no, supplier_id, produced_at, expired_at, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_lot',lt.lot_id),
       legacy.rebirth_uuid('inventory-quality','iq_material',lt.mat_id),
       lt.lot_no,
       CASE WHEN lt.sup_id IS NULL THEN NULL
            ELSE legacy.rebirth_uuid('inventory-quality','iq_supplier',lt.sup_id) END,
       lt.prod_date, lt.exp_date, lt.lot_id
  FROM legacy.lot_master lt;

INSERT INTO tnet.iq_stock(id, material_id, location_id, lot_id, qty, unit, stock_type, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_stock',st.stk_id),
       legacy.rebirth_uuid('inventory-quality','iq_material',st.mat_id),
       legacy.rebirth_uuid('inventory-quality','iq_location',st.loc_id),
       CASE WHEN st.lot_id IS NULL THEN NULL
            ELSE legacy.rebirth_uuid('inventory-quality','iq_lot',st.lot_id) END,
       st.qty,
       legacy.norm_code('inventory-quality','iq_stock','unit',st.uom),
       legacy.norm_code('inventory-quality','iq_stock','stock_type',st.stk_type),
       st.stk_id
  FROM legacy.stock st;

INSERT INTO tnet.iq_stock_txn(id, stock_id, txn_type, qty, occurred_at, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_stock_txn',t.txn_id),
       legacy.rebirth_uuid('inventory-quality','iq_stock',t.stk_id),
       t.txn_type, t.qty, t.txn_time, t.txn_id
  FROM legacy.stock_txn t;

INSERT INTO tnet.iq_inspection_plan(id, code, name, material_id, is_active, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_inspection_plan',p.plan_id),
       p.plan_code, p.plan_name,
       CASE WHEN p.mat_id IS NULL THEN NULL
            ELSE legacy.rebirth_uuid('inventory-quality','iq_material',p.mat_id) END,
       COALESCE(legacy.norm_code('inventory-quality','iq_inspection_plan','yes_no',p.enabled)::boolean, true),
       p.plan_id
  FROM legacy.qc_plan p;

INSERT INTO tnet.iq_inspection_item(id, plan_id, seq_no, item_name, unit, lower_limit, upper_limit, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_inspection_item',i.item_id),
       legacy.rebirth_uuid('inventory-quality','iq_inspection_plan',i.plan_id),
       i.seq_no, i.item_name,
       legacy.norm_code('inventory-quality','iq_inspection_item','unit',i.uom),
       i.low_limit, i.up_limit, i.item_id
  FROM legacy.qc_plan_item i;

INSERT INTO tnet.iq_inspection_order(id, code, plan_id, lot_id, inspect_result, inspected_at, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_inspection_order',o.order_id),
       o.order_code,
       CASE WHEN o.plan_id IS NULL THEN NULL
            ELSE legacy.rebirth_uuid('inventory-quality','iq_inspection_plan',o.plan_id) END,
       CASE WHEN o.lot_id IS NULL THEN NULL
            ELSE legacy.rebirth_uuid('inventory-quality','iq_lot',o.lot_id) END,
       legacy.norm_code('inventory-quality','iq_inspection_order','inspect_result',o.result),
       o.inspect_time, o.order_id
  FROM legacy.qc_order o;

INSERT INTO tnet.iq_inspection_result(id, order_id, item_id, measured, inspect_result, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_inspection_result',r.res_id),
       legacy.rebirth_uuid('inventory-quality','iq_inspection_order',r.order_id),
       legacy.rebirth_uuid('inventory-quality','iq_inspection_item',r.item_id),
       r.measured,
       legacy.norm_code('inventory-quality','iq_inspection_result','inspect_result',r.result),
       r.res_id
  FROM legacy.qc_result r;

INSERT INTO tnet.iq_quality_status(id, stock_id, quality_status, changed_at, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_quality_status',q.qs_id),
       legacy.rebirth_uuid('inventory-quality','iq_stock',q.stk_id),
       legacy.norm_code('inventory-quality','iq_quality_status','quality_status',q.qs_code),
       q.chg_time, q.qs_id
  FROM legacy.stock_quality q;

INSERT INTO tnet.iq_hold_order(id, code, stock_id, reason, released_at, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_hold_order',h.hold_id),
       h.hold_code,
       legacy.rebirth_uuid('inventory-quality','iq_stock',h.stk_id),
       h.reason, h.release_time, h.hold_id
  FROM legacy.hold_order h;

INSERT INTO tnet.iq_scrap_order(id, code, stock_id, qty, reason, scrapped_at, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_scrap_order',sc.scrap_id),
       sc.scrap_code,
       legacy.rebirth_uuid('inventory-quality','iq_stock',sc.stk_id),
       sc.qty, sc.reason, sc.scrap_time, sc.scrap_id
  FROM legacy.scrap_order sc;

INSERT INTO tnet.iq_nonconformance(id, code, lot_id, description, quality_status, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_nonconformance',n.nc_id),
       n.nc_code,
       CASE WHEN n.lot_id IS NULL THEN NULL
            ELSE legacy.rebirth_uuid('inventory-quality','iq_lot',n.lot_id) END,
       n.descr,
       legacy.norm_code('inventory-quality','iq_nonconformance','quality_status',n.qs_code),
       n.nc_id
  FROM legacy.nc_master n;

INSERT INTO tnet.iq_capa(id, nonconformance_id, action, due_at, closed_at, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_capa',c.capa_id),
       legacy.rebirth_uuid('inventory-quality','iq_nonconformance',c.nc_id),
       c.action_text, c.due_time, c.close_time, c.capa_id
  FROM legacy.capa c;

INSERT INTO tnet.iq_sample(id, order_id, sample_no, qty, unit, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_sample',sp.sample_id),
       legacy.rebirth_uuid('inventory-quality','iq_inspection_order',sp.order_id),
       sp.sample_no, sp.qty,
       legacy.norm_code('inventory-quality','iq_sample','unit',sp.uom),
       sp.sample_id
  FROM legacy.qc_sample sp;

INSERT INTO tnet.iq_certificate(id, lot_id, cert_no, issued_at, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_certificate',ct.cert_id),
       legacy.rebirth_uuid('inventory-quality','iq_lot',ct.lot_id),
       ct.cert_no, ct.issue_time, ct.cert_id
  FROM legacy.certificate ct;

INSERT INTO tnet.iq_audit_log(id, entity, entity_id, action, occurred_at, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_audit_log',a.log_id),
       a.entity, legacy.rebirth_uuid('inventory-quality',a.entity,a.entity_id),
       a.action, a.log_time, a.log_id
  FROM legacy.audit_log a;

INSERT INTO tnet.iq_uom(id, code, name, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_uom',u.uom_id),
       legacy.norm_code('inventory-quality','iq_uom','unit',u.uom_code),
       u.uom_name, u.uom_id
  FROM legacy.uom u;

INSERT INTO tnet.iq_reason_code(id, code, name, category, src_id)
SELECT legacy.rebirth_uuid('inventory-quality','iq_reason_code',rc.rc_id),
       rc.rc_code, rc.rc_name, rc.category, rc.rc_id
  FROM legacy.reason_code rc;

-- ---------------------------------------------------------------------------
-- 5. 回填 uuid_map（供下游域引用）
-- ---------------------------------------------------------------------------
INSERT INTO legacy.uuid_map(domain, table_name, old_id, new_id)
SELECT 'inventory-quality', 'iq_warehouse', src_id, id FROM tnet.iq_warehouse
UNION ALL SELECT 'inventory-quality', 'iq_location', src_id, id FROM tnet.iq_location
UNION ALL SELECT 'inventory-quality', 'iq_material', src_id, id FROM tnet.iq_material
UNION ALL SELECT 'inventory-quality', 'iq_supplier', src_id, id FROM tnet.iq_supplier
UNION ALL SELECT 'inventory-quality', 'iq_customer', src_id, id FROM tnet.iq_customer
UNION ALL SELECT 'inventory-quality', 'iq_lot', src_id, id FROM tnet.iq_lot
UNION ALL SELECT 'inventory-quality', 'iq_stock', src_id, id FROM tnet.iq_stock
UNION ALL SELECT 'inventory-quality', 'iq_stock_txn', src_id, id FROM tnet.iq_stock_txn
UNION ALL SELECT 'inventory-quality', 'iq_inspection_plan', src_id, id FROM tnet.iq_inspection_plan
UNION ALL SELECT 'inventory-quality', 'iq_inspection_item', src_id, id FROM tnet.iq_inspection_item
UNION ALL SELECT 'inventory-quality', 'iq_inspection_order', src_id, id FROM tnet.iq_inspection_order
UNION ALL SELECT 'inventory-quality', 'iq_inspection_result', src_id, id FROM tnet.iq_inspection_result
UNION ALL SELECT 'inventory-quality', 'iq_quality_status', src_id, id FROM tnet.iq_quality_status
UNION ALL SELECT 'inventory-quality', 'iq_hold_order', src_id, id FROM tnet.iq_hold_order
UNION ALL SELECT 'inventory-quality', 'iq_scrap_order', src_id, id FROM tnet.iq_scrap_order
UNION ALL SELECT 'inventory-quality', 'iq_nonconformance', src_id, id FROM tnet.iq_nonconformance
UNION ALL SELECT 'inventory-quality', 'iq_capa', src_id, id FROM tnet.iq_capa
UNION ALL SELECT 'inventory-quality', 'iq_sample', src_id, id FROM tnet.iq_sample
UNION ALL SELECT 'inventory-quality', 'iq_certificate', src_id, id FROM tnet.iq_certificate
UNION ALL SELECT 'inventory-quality', 'iq_audit_log', src_id, id FROM tnet.iq_audit_log
UNION ALL SELECT 'inventory-quality', 'iq_uom', src_id, id FROM tnet.iq_uom
UNION ALL SELECT 'inventory-quality', 'iq_reason_code', src_id, id FROM tnet.iq_reason_code
ON CONFLICT (domain, table_name, old_id) DO UPDATE SET new_id = EXCLUDED.new_id;

COMMIT;
