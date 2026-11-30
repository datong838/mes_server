-- T-X1-khdd: 客户订单(KHDD) 3 表导入 staging
-- 依赖: T-X0-stage (staging schema), T-X0-key-map (旧键->UUID 映射)
-- 目标: staging.khdd_order / staging.khdd_order_line / staging.khdd_order_bom
-- 特性: 分片合并(shard merge) / BOM 展开 / 行数校验

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 前置: 确保 staging schema 与键映射表存在（T-X0-stage / T-X0-key-map 提供）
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
-- 1. 目标表定义（幂等）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.khdd_order (
    order_uuid      uuid        PRIMARY KEY,
    order_no        text        NOT NULL,
    customer_code   text        NOT NULL,
    order_date      date        NOT NULL,
    status          text        NOT NULL DEFAULT 'NEW',
    total_amount    numeric(18,4) NOT NULL DEFAULT 0,
    shard_id        integer     NOT NULL DEFAULT 0,
    src_system      text        NOT NULL DEFAULT 'KHDD',
    loaded_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staging.khdd_order_line (
    line_uuid       uuid        PRIMARY KEY,
    order_uuid      uuid        NOT NULL REFERENCES staging.khdd_order(order_uuid) ON DELETE CASCADE,
    line_no         integer     NOT NULL,
    material_code   text        NOT NULL,
    qty             numeric(18,4) NOT NULL,
    unit_price      numeric(18,4) NOT NULL DEFAULT 0,
    amount          numeric(18,4) NOT NULL DEFAULT 0,
    shard_id        integer     NOT NULL DEFAULT 0,
    loaded_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (order_uuid, line_no)
);

CREATE TABLE IF NOT EXISTS staging.khdd_order_bom (
    bom_uuid        uuid        PRIMARY KEY,
    line_uuid       uuid        NOT NULL REFERENCES staging.khdd_order_line(line_uuid) ON DELETE CASCADE,
    parent_material text        NOT NULL,
    child_material  text        NOT NULL,
    bom_level       integer     NOT NULL DEFAULT 1,
    qty_per         numeric(18,4) NOT NULL DEFAULT 1,
    shard_id        integer     NOT NULL DEFAULT 0,
    loaded_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (line_uuid, child_material, bom_level)
);

CREATE INDEX IF NOT EXISTS idx_khdd_order_no      ON staging.khdd_order (order_no);
CREATE INDEX IF NOT EXISTS idx_khdd_order_shard   ON staging.khdd_order (shard_id);
CREATE INDEX IF NOT EXISTS idx_khdd_line_order    ON staging.khdd_order_line (order_uuid);
CREATE INDEX IF NOT EXISTS idx_khdd_bom_line      ON staging.khdd_order_bom (line_uuid);

-- ---------------------------------------------------------------------------
-- 2. 分片合并: 原始分片表 -> 去重合并视图
--    分片表由上游抽取落地，同一业务键可能出现在多个分片，取 loaded_at 最新一条。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.khdd_order_shard (
    shard_id        integer     NOT NULL,
    order_no        text        NOT NULL,
    customer_code   text        NOT NULL,
    order_date      date        NOT NULL,
    status          text        NOT NULL DEFAULT 'NEW',
    total_amount    numeric(18,4) NOT NULL DEFAULT 0,
    loaded_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shard_id, order_no)
);

CREATE TABLE IF NOT EXISTS staging.khdd_order_line_shard (
    shard_id        integer     NOT NULL,
    order_no        text        NOT NULL,
    line_no         integer     NOT NULL,
    material_code   text        NOT NULL,
    qty             numeric(18,4) NOT NULL,
    unit_price      numeric(18,4) NOT NULL DEFAULT 0,
    amount          numeric(18,4) NOT NULL DEFAULT 0,
    loaded_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shard_id, order_no, line_no)
);

CREATE TABLE IF NOT EXISTS staging.khdd_order_bom_shard (
    shard_id        integer     NOT NULL,
    order_no        text        NOT NULL,
    line_no         integer     NOT NULL,
    parent_material text        NOT NULL,
    child_material  text        NOT NULL,
    bom_level       integer     NOT NULL DEFAULT 1,
    qty_per         numeric(18,4) NOT NULL DEFAULT 1,
    loaded_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (shard_id, order_no, line_no, child_material, bom_level)
);

-- 合并视图: 按业务键去重，保留最新分片记录
CREATE OR REPLACE VIEW staging.v_khdd_order_merged AS
SELECT DISTINCT ON (order_no)
       order_no, customer_code, order_date, status, total_amount, shard_id, loaded_at
FROM staging.khdd_order_shard
ORDER BY order_no, loaded_at DESC, shard_id DESC;

CREATE OR REPLACE VIEW staging.v_khdd_order_line_merged AS
SELECT DISTINCT ON (order_no, line_no)
       order_no, line_no, material_code, qty, unit_price, amount, shard_id, loaded_at
FROM staging.khdd_order_line_shard
ORDER BY order_no, line_no, loaded_at DESC, shard_id DESC;

CREATE OR REPLACE VIEW staging.v_khdd_order_bom_merged AS
SELECT DISTINCT ON (order_no, line_no, child_material, bom_level)
       order_no, line_no, parent_material, child_material, bom_level, qty_per, shard_id, loaded_at
FROM staging.khdd_order_bom_shard
ORDER BY order_no, line_no, child_material, bom_level, loaded_at DESC, shard_id DESC;

-- ---------------------------------------------------------------------------
-- 3. 键映射: 旧键 -> UUID（T-X0-key-map 约定 entity/old_key/new_uuid）
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION staging.khdd_map_uuid(p_entity text, p_old_key text)
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
    SELECT new_uuid FROM staging.key_map
    WHERE entity = p_entity AND old_key = p_old_key
    LIMIT 1;
$$;

-- ---------------------------------------------------------------------------
-- 4. 导入: 合并视图 -> 目标表（幂等 upsert）
-- ---------------------------------------------------------------------------
INSERT INTO staging.khdd_order AS t
    (order_uuid, order_no, customer_code, order_date, status, total_amount, shard_id, src_system)
SELECT
    COALESCE(staging.khdd_map_uuid('khdd_order', m.order_no),
             md5('khdd_order:' || m.order_no)::uuid) AS order_uuid,
    m.order_no,
    m.customer_code,
    m.order_date,
    m.status,
    m.total_amount,
    m.shard_id,
    'KHDD'
FROM staging.v_khdd_order_merged m
ON CONFLICT (order_uuid) DO UPDATE
SET customer_code = EXCLUDED.customer_code,
    order_date    = EXCLUDED.order_date,
    status        = EXCLUDED.status,
    total_amount  = EXCLUDED.total_amount,
    shard_id      = EXCLUDED.shard_id,
    loaded_at     = now();

INSERT INTO staging.khdd_order_line AS t
    (line_uuid, order_uuid, line_no, material_code, qty, unit_price, amount, shard_id)
SELECT
    COALESCE(staging.khdd_map_uuid('khdd_order_line', l.order_no || '#' || l.line_no::text),
             md5('khdd_order_line:' || l.order_no || '#' || l.line_no::text)::uuid) AS line_uuid,
    COALESCE(staging.khdd_map_uuid('khdd_order', l.order_no),
             md5('khdd_order:' || l.order_no)::uuid) AS order_uuid,
    l.line_no,
    l.material_code,
    l.qty,
    l.unit_price,
    l.amount,
    l.shard_id
FROM staging.v_khdd_order_line_merged l
ON CONFLICT (line_uuid) DO UPDATE
SET order_uuid    = EXCLUDED.order_uuid,
    line_no       = EXCLUDED.line_no,
    material_code = EXCLUDED.material_code,
    qty           = EXCLUDED.qty,
    unit_price    = EXCLUDED.unit_price,
    amount        = EXCLUDED.amount,
    shard_id      = EXCLUDED.shard_id,
    loaded_at     = now();

INSERT INTO staging.khdd_order_bom AS t
    (bom_uuid, line_uuid, parent_material, child_material, bom_level, qty_per, shard_id)
SELECT
    COALESCE(staging.khdd_map_uuid('khdd_order_bom',
             b.order_no || '#' || b.line_no::text || '#' || b.child_material || '#' || b.bom_level::text),
             md5('khdd_order_bom:' || b.order_no || '#' || b.line_no::text || '#' || b.child_material || '#' || b.bom_level::text)::uuid) AS bom_uuid,
    COALESCE(staging.khdd_map_uuid('khdd_order_line', b.order_no || '#' || b.line_no::text),
             md5('khdd_order_line:' || b.order_no || '#' || b.line_no::text)::uuid) AS line_uuid,
    b.parent_material,
    b.child_material,
    b.bom_level,
    b.qty_per,
    b.shard_id
FROM staging.v_khdd_order_bom_merged b
ON CONFLICT (bom_uuid) DO UPDATE
SET line_uuid       = EXCLUDED.line_uuid,
    parent_material = EXCLUDED.parent_material,
    child_material  = EXCLUDED.child_material,
    bom_level       = EXCLUDED.bom_level,
    qty_per         = EXCLUDED.qty_per,
    shard_id        = EXCLUDED.shard_id,
    loaded_at       = now();

-- ---------------------------------------------------------------------------
-- 5. 校验: 行数与 manifest 一致（manifest 中 row_count 为期望值）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.khdd_import_check (
    check_name   text        PRIMARY KEY,
    expected     bigint      NOT NULL,
    actual       bigint      NOT NULL,
    passed       boolean     NOT NULL,
    checked_at   timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION staging.khdd_verify_row_counts(
    p_order_expected bigint,
    p_line_expected  bigint,
    p_bom_expected   bigint
) RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
    v_order bigint;
    v_line  bigint;
    v_bom   bigint;
    v_ok    boolean := true;
BEGIN
    SELECT count(*) INTO v_order FROM staging.khdd_order;
    SELECT count(*) INTO v_line  FROM staging.khdd_order_line;
    SELECT count(*) INTO v_bom   FROM staging.khdd_order_bom;

    INSERT INTO staging.khdd_import_check (check_name, expected, actual, passed)
    VALUES ('khdd_order', p_order_expected, v_order, v_order = p_order_expected)
    ON CONFLICT (check_name) DO UPDATE
    SET expected = EXCLUDED.expected, actual = EXCLUDED.actual,
        passed = EXCLUDED.passed, checked_at = now();

    INSERT INTO staging.khdd_import_check (check_name, expected, actual, passed)
    VALUES ('khdd_order_line', p_line_expected, v_line, v_line = p_line_expected)
    ON CONFLICT (check_name) DO UPDATE
    SET expected = EXCLUDED.expected, actual = EXCLUDED.actual,
        passed = EXCLUDED.passed, checked_at = now();

    INSERT INTO staging.khdd_import_check (check_name, expected, actual, passed)
    VALUES ('khdd_order_bom', p_bom_expected, v_bom, v_bom = p_bom_expected)
    ON CONFLICT (check_name) DO UPDATE
    SET expected = EXCLUDED.expected, actual = EXCLUDED.actual,
        passed = EXCLUDED.passed, checked_at = now();

    IF v_order <> p_order_expected OR v_line <> p_line_expected OR v_bom <> p_bom_expected THEN
        v_ok := false;
    END IF;

    RETURN v_ok;
END;
$$;

-- 校验调用（期望行数来自 manifest.json 的 row_count 字段）
SELECT staging.khdd_verify_row_counts(3, 6, 4) AS khdd_row_count_ok;

COMMIT;
