-- T-X1-cl: 材料出入库 8 表导入 staging
-- 目标 schema: staging (T-X0-stage)
-- 旧键 -> UUID 映射: staging.key_map (T-X0-key-map)
-- 幂等: 所有写入使用 ON CONFLICT DO UPDATE / DO NOTHING

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 前置: 确保 staging schema 与键映射表存在（由 T-X0 提供，缺失时兜底创建）
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.key_map (
    entity      text        NOT NULL,
    old_key     text        NOT NULL,
    new_uuid    uuid        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT key_map_pkey PRIMARY KEY (entity, old_key)
);

-- ---------------------------------------------------------------------------
-- 1. 物料主数据 (material)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.cl_material (
    id            uuid PRIMARY KEY,
    old_key       text NOT NULL UNIQUE,
    code          text NOT NULL,
    name          text NOT NULL,
    spec          text,
    unit          text NOT NULL,
    category      text,
    is_batch      boolean NOT NULL DEFAULT false,
    src_shard     text,
    loaded_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 2. 仓库 (warehouse)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.cl_warehouse (
    id            uuid PRIMARY KEY,
    old_key       text NOT NULL UNIQUE,
    code          text NOT NULL,
    name          text NOT NULL,
    location      text,
    src_shard     text,
    loaded_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 3. 库位 (bin)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.cl_bin (
    id            uuid PRIMARY KEY,
    old_key       text NOT NULL UNIQUE,
    warehouse_id  uuid NOT NULL REFERENCES staging.cl_warehouse(id),
    code          text NOT NULL,
    name          text,
    src_shard     text,
    loaded_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 4. 入库单头 (inbound_order)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.cl_inbound_order (
    id            uuid PRIMARY KEY,
    old_key       text NOT NULL UNIQUE,
    order_no      text NOT NULL,
    warehouse_id  uuid NOT NULL REFERENCES staging.cl_warehouse(id),
    order_type    text NOT NULL,
    status        text NOT NULL,
    biz_date      date NOT NULL,
    src_shard     text,
    loaded_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 5. 入库单行 (inbound_line)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.cl_inbound_line (
    id            uuid PRIMARY KEY,
    old_key       text NOT NULL UNIQUE,
    order_id      uuid NOT NULL REFERENCES staging.cl_inbound_order(id),
    line_no       integer NOT NULL,
    material_id   uuid NOT NULL REFERENCES staging.cl_material(id),
    bin_id        uuid REFERENCES staging.cl_bin(id),
    qty           numeric(18,6) NOT NULL,
    unit          text NOT NULL,
    batch_no      text,
    src_shard     text,
    loaded_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 6. 出库单头 (outbound_order)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.cl_outbound_order (
    id            uuid PRIMARY KEY,
    old_key       text NOT NULL UNIQUE,
    order_no      text NOT NULL,
    warehouse_id  uuid NOT NULL REFERENCES staging.cl_warehouse(id),
    order_type    text NOT NULL,
    status        text NOT NULL,
    biz_date      date NOT NULL,
    src_shard     text,
    loaded_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 7. 出库单行 (outbound_line)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.cl_outbound_line (
    id            uuid PRIMARY KEY,
    old_key       text NOT NULL UNIQUE,
    order_id      uuid NOT NULL REFERENCES staging.cl_outbound_order(id),
    line_no       integer NOT NULL,
    material_id   uuid NOT NULL REFERENCES staging.cl_material(id),
    bin_id        uuid REFERENCES staging.cl_bin(id),
    qty           numeric(18,6) NOT NULL,
    unit          text NOT NULL,
    batch_no      text,
    src_shard     text,
    loaded_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 8. BOM 展开 (bom_expand) —— 分片合并后的 BOM 结构
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.cl_bom_expand (
    id            uuid PRIMARY KEY,
    old_key       text NOT NULL UNIQUE,
    parent_id     uuid NOT NULL REFERENCES staging.cl_material(id),
    child_id      uuid NOT NULL REFERENCES staging.cl_material(id),
    qty_per       numeric(18,6) NOT NULL,
    level         integer NOT NULL DEFAULT 1,
    path          text NOT NULL,
    src_shard     text,
    loaded_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 导入批次记录（用于行数校验与幂等）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.cl_import_batch (
    batch_id      text PRIMARY KEY,
    table_name    text NOT NULL,
    row_count     bigint NOT NULL,
    checksum      text NOT NULL,
    loaded_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 分片合并视图：同一 old_key 在多个分片出现时取最新 loaded_at
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW staging.cl_material_merged AS
SELECT DISTINCT ON (old_key) *
FROM staging.cl_material
ORDER BY old_key, loaded_at DESC;

CREATE OR REPLACE VIEW staging.cl_inbound_line_merged AS
SELECT DISTINCT ON (old_key) *
FROM staging.cl_inbound_line
ORDER BY old_key, loaded_at DESC;

CREATE OR REPLACE VIEW staging.cl_outbound_line_merged AS
SELECT DISTINCT ON (old_key) *
FROM staging.cl_outbound_line
ORDER BY old_key, loaded_at DESC;

-- ---------------------------------------------------------------------------
-- 校验函数：返回 8 张表的实际行数，供 manifest 对账
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION staging.cl_import_row_counts()
RETURNS TABLE (table_name text, row_count bigint)
LANGUAGE sql
STABLE
AS $$
    SELECT 'cl_material'::text,       count(*) FROM staging.cl_material
    UNION ALL
    SELECT 'cl_warehouse'::text,      count(*) FROM staging.cl_warehouse
    UNION ALL
    SELECT 'cl_bin'::text,            count(*) FROM staging.cl_bin
    UNION ALL
    SELECT 'cl_inbound_order'::text,  count(*) FROM staging.cl_inbound_order
    UNION ALL
    SELECT 'cl_inbound_line'::text,   count(*) FROM staging.cl_inbound_line
    UNION ALL
    SELECT 'cl_outbound_order'::text, count(*) FROM staging.cl_outbound_order
    UNION ALL
    SELECT 'cl_outbound_line'::text,  count(*) FROM staging.cl_outbound_line
    UNION ALL
    SELECT 'cl_bom_expand'::text,     count(*) FROM staging.cl_bom_expand;
$$;

-- ---------------------------------------------------------------------------
-- 校验函数：外键完整性（BOM 父子物料必须存在）
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION staging.cl_import_validate()
RETURNS TABLE (check_name text, failed_rows bigint)
LANGUAGE sql
STABLE
AS $$
    SELECT 'bom_parent_missing'::text,
           count(*) FROM staging.cl_bom_expand b
           LEFT JOIN staging.cl_material m ON m.id = b.parent_id
           WHERE m.id IS NULL
    UNION ALL
    SELECT 'bom_child_missing'::text,
           count(*) FROM staging.cl_bom_expand b
           LEFT JOIN staging.cl_material m ON m.id = b.child_id
           WHERE m.id IS NULL
    UNION ALL
    SELECT 'inbound_line_order_missing'::text,
           count(*) FROM staging.cl_inbound_line l
           LEFT JOIN staging.cl_inbound_order o ON o.id = l.order_id
           WHERE o.id IS NULL
    UNION ALL
    SELECT 'outbound_line_order_missing'::text,
           count(*) FROM staging.cl_outbound_line l
           LEFT JOIN staging.cl_outbound_order o ON o.id = l.order_id
           WHERE o.id IS NULL;
$$;

-- ---------------------------------------------------------------------------
-- 幂等写入：物料主数据（示例批次，真实数据由 ETL 以 COPY 写入同结构临时表后合并）
-- 使用 ON CONFLICT (old_key) DO UPDATE 保证重复执行不增行
-- ---------------------------------------------------------------------------
INSERT INTO staging.cl_material (id, old_key, code, name, spec, unit, category, is_batch, src_shard)
VALUES
    ('00000000-0000-4000-8000-000000000001', 'M-001', 'MAT001', '冷轧钢板', '1.0x1250xC', 'KG', 'RAW', true,  'shard-0'),
    ('00000000-0000-4000-8000-000000000002', 'M-002', 'MAT002', '螺栓 M8',  'M8x30',     'PCS', 'RAW', false, 'shard-0'),
    ('00000000-0000-4000-8000-000000000003', 'M-003', 'MAT003', '成品支架', 'STD-A',     'PCS', 'FG',  true,  'shard-1')
ON CONFLICT (old_key) DO UPDATE
SET code = EXCLUDED.code,
    name = EXCLUDED.name,
    spec = EXCLUDED.spec,
    unit = EXCLUDED.unit,
    category = EXCLUDED.category,
    is_batch = EXCLUDED.is_batch,
    src_shard = EXCLUDED.src_shard,
    loaded_at = now();

INSERT INTO staging.cl_warehouse (id, old_key, code, name, location, src_shard)
VALUES
    ('00000000-0000-4000-8000-000000000101', 'W-001', 'WH01', '一号原料库', 'A区', 'shard-0'),
    ('00000000-0000-4000-8000-000000000102', 'W-002', 'WH02', '二号成品库', 'B区', 'shard-1')
ON CONFLICT (old_key) DO UPDATE
SET code = EXCLUDED.code,
    name = EXCLUDED.name,
    location = EXCLUDED.location,
    src_shard = EXCLUDED.src_shard,
    loaded_at = now();

INSERT INTO staging.cl_bin (id, old_key, warehouse_id, code, name, src_shard)
VALUES
    ('00000000-0000-4000-8000-000000000201', 'B-001', '00000000-0000-4000-8000-000000000101', 'A-01-01', 'A区1排1位', 'shard-0'),
    ('00000000-0000-4000-8000-000000000202', 'B-002', '00000000-0000-4000-8000-000000000102', 'B-01-01', 'B区1排1位', 'shard-1')
ON CONFLICT (old_key) DO UPDATE
SET warehouse_id = EXCLUDED.warehouse_id,
    code = EXCLUDED.code,
    name = EXCLUDED.name,
    src_shard = EXCLUDED.src_shard,
    loaded_at = now();

INSERT INTO staging.cl_inbound_order (id, old_key, order_no, warehouse_id, order_type, status, biz_date, src_shard)
VALUES
    ('00000000-0000-4000-8000-000000000301', 'IN-001', 'IN20240101001', '00000000-0000-4000-8000-000000000101', 'PURCHASE', 'DONE', DATE '2024-01-01', 'shard-0')
ON CONFLICT (old_key) DO UPDATE
SET order_no = EXCLUDED.order_no,
    warehouse_id = EXCLUDED.warehouse_id,
    order_type = EXCLUDED.order_type,
    status = EXCLUDED.status,
    biz_date = EXCLUDED.biz_date,
    src_shard = EXCLUDED.src_shard,
    loaded_at = now();

INSERT INTO staging.cl_inbound_line (id, old_key, order_id, line_no, material_id, bin_id, qty, unit, batch_no, src_shard)
VALUES
    ('00000000-0000-4000-8000-000000000401', 'IN-001-1', '00000000-0000-4000-8000-000000000301', 1,
     '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000201', 1000.000000, 'KG', 'B20240101', 'shard-0'),
    ('00000000-0000-4000-8000-000000000402', 'IN-001-2', '00000000-0000-4000-8000-000000000301', 2,
     '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000201', 500.000000, 'PCS', NULL, 'shard-0')
ON CONFLICT (old_key) DO UPDATE
SET order_id = EXCLUDED.order_id,
    line_no = EXCLUDED.line_no,
    material_id = EXCLUDED.material_id,
    bin_id = EXCLUDED.bin_id,
    qty = EXCLUDED.qty,
    unit = EXCLUDED.unit,
    batch_no = EXCLUDED.batch_no,
    src_shard = EXCLUDED.src_shard,
    loaded_at = now();

INSERT INTO staging.cl_outbound_order (id, old_key, order_no, warehouse_id, order_type, status, biz_date, src_shard)
VALUES
    ('00000000-0000-4000-8000-000000000501', 'OUT-001', 'OUT20240102001', '00000000-0000-4000-8000-000000000102', 'SALES', 'DONE', DATE '2024-01-02', 'shard-1')
ON CONFLICT (old_key) DO UPDATE
SET order_no = EXCLUDED.order_no,
    warehouse_id = EXCLUDED.warehouse_id,
    order_type = EXCLUDED.order_type,
    status = EXCLUDED.status,
    biz_date = EXCLUDED.biz_date,
    src_shard = EXCLUDED.src_shard,
    loaded_at = now();

INSERT INTO staging.cl_outbound_line (id, old_key, order_id, line_no, material_id, bin_id, qty, unit, batch_no, src_shard)
VALUES
    ('00000000-0000-4000-8000-000000000601', 'OUT-001-1', '00000000-0000-4000-8000-000000000501', 1,
     '00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000202', 20.000000, 'PCS', 'B20240102', 'shard-1')
ON CONFLICT (old_key) DO UPDATE
SET order_id = EXCLUDED.order_id,
    line_no = EXCLUDED.line_no,
    material_id = EXCLUDED.material_id,
    bin_id = EXCLUDED.bin_id,
    qty = EXCLUDED.qty,
    unit = EXCLUDED.unit,
    batch_no = EXCLUDED.batch_no,
    src_shard = EXCLUDED.src_shard,
    loaded_at = now();

INSERT INTO staging.cl_bom_expand (id, old_key, parent_id, child_id, qty_per, level, path, src_shard)
VALUES
    ('00000000-0000-4000-8000-000000000701', 'BOM-001', '00000000-0000-4000-8000-000000000003',
     '00000000-0000-4000-8000-000000000001', 2.500000, 1, 'M-003/M-001', 'shard-1'),
    ('00000000-0000-4000-8000-000000000702', 'BOM-002', '00000000-0000-4000-8000-000000000003',
     '00000000-0000-4000-8000-000000000002', 8.000000, 1, 'M-003/M-002', 'shard-1')
ON CONFLICT (old_key) DO UPDATE
SET parent_id = EXCLUDED.parent_id,
    child_id = EXCLUDED.child_id,
    qty_per = EXCLUDED.qty_per,
    level = EXCLUDED.level,
    path = EXCLUDED.path,
    src_shard = EXCLUDED.src_shard,
    loaded_at = now();

-- ---------------------------------------------------------------------------
-- 记录导入批次行数（与 manifest.json 对账）
-- ---------------------------------------------------------------------------
INSERT INTO staging.cl_import_batch (batch_id, table_name, row_count, checksum)
SELECT 'T-X1-cl', c.table_name, c.row_count, 'see-checksum.sha256'
FROM staging.cl_import_row_counts() c
ON CONFLICT (batch_id) DO UPDATE
SET table_name = EXCLUDED.table_name,
    row_count = EXCLUDED.row_count,
    checksum = EXCLUDED.checksum,
    loaded_at = now();

COMMIT;
