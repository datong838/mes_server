-- T-X1-schedule: 排产域导入脚本 (TNET / import)
-- 目标: staging schema (T-X0-stage), 旧键->UUID 映射 (T-X0-key-map)
-- 3 张表: schedule_plan (分片合并), schedule_bom (BOM), schedule_check (校验)

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 前置: 确保 staging schema 与键映射表存在 (由 T-X0 提供, 此处幂等兜底)
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.key_map (
    domain      text        NOT NULL,
    entity      text        NOT NULL,
    old_key     text        NOT NULL,
    new_uuid    uuid        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (domain, entity, old_key)
);

-- ---------------------------------------------------------------------------
-- 1. staging.schedule_plan  (排产计划, 含分片合并)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.schedule_plan (
    plan_id        uuid        NOT NULL,
    plan_no        text        NOT NULL,
    shard_no       integer     NOT NULL,
    shard_total    integer     NOT NULL,
    merged_from    text[]      NOT NULL DEFAULT '{}',
    product_code   text        NOT NULL,
    line_code      text        NOT NULL,
    plan_qty       numeric(18,4) NOT NULL,
    plan_start     timestamptz NOT NULL,
    plan_end       timestamptz NOT NULL,
    status         text        NOT NULL,
    src_batch      text        NOT NULL,
    loaded_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT schedule_plan_pk PRIMARY KEY (plan_id),
    CONSTRAINT schedule_plan_qty_ck CHECK (plan_qty >= 0),
    CONSTRAINT schedule_plan_shard_ck CHECK (shard_no >= 0 AND shard_total >= 1 AND shard_no < shard_total),
    CONSTRAINT schedule_plan_time_ck CHECK (plan_end >= plan_start)
);

CREATE INDEX IF NOT EXISTS schedule_plan_no_idx ON staging.schedule_plan (plan_no);
CREATE INDEX IF NOT EXISTS schedule_plan_line_idx ON staging.schedule_plan (line_code);

-- ---------------------------------------------------------------------------
-- 2. staging.schedule_bom  (排产 BOM 展开)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.schedule_bom (
    bom_id         uuid        NOT NULL,
    plan_id        uuid        NOT NULL,
    parent_code    text        NOT NULL,
    component_code text        NOT NULL,
    level_no       integer     NOT NULL,
    qty_per        numeric(18,6) NOT NULL,
    unit           text        NOT NULL,
    src_batch      text        NOT NULL,
    loaded_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT schedule_bom_pk PRIMARY KEY (bom_id),
    CONSTRAINT schedule_bom_qty_ck CHECK (qty_per >= 0),
    CONSTRAINT schedule_bom_level_ck CHECK (level_no >= 0),
    CONSTRAINT schedule_bom_plan_fk FOREIGN KEY (plan_id) REFERENCES staging.schedule_plan (plan_id)
);

CREATE INDEX IF NOT EXISTS schedule_bom_plan_idx ON staging.schedule_bom (plan_id);
CREATE INDEX IF NOT EXISTS schedule_bom_component_idx ON staging.schedule_bom (component_code);

-- ---------------------------------------------------------------------------
-- 3. staging.schedule_check  (导入校验结果)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.schedule_check (
    check_id     uuid        NOT NULL,
    plan_id      uuid        NOT NULL,
    check_code   text        NOT NULL,
    check_level  text        NOT NULL,
    passed       boolean     NOT NULL,
    message      text        NOT NULL DEFAULT '',
    src_batch    text        NOT NULL,
    loaded_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT schedule_check_pk PRIMARY KEY (check_id),
    CONSTRAINT schedule_check_level_ck CHECK (check_level IN ('ERROR','WARN','INFO')),
    CONSTRAINT schedule_check_plan_fk FOREIGN KEY (plan_id) REFERENCES staging.schedule_plan (plan_id)
);

CREATE INDEX IF NOT EXISTS schedule_check_plan_idx ON staging.schedule_check (plan_id);

-- ---------------------------------------------------------------------------
-- 4. 清空本批次 (幂等: 重复导入同一 src_batch 不产生重复行)
-- ---------------------------------------------------------------------------
DELETE FROM staging.schedule_check WHERE src_batch = 'T-X1-schedule';
DELETE FROM staging.schedule_bom   WHERE src_batch = 'T-X1-schedule';
DELETE FROM staging.schedule_plan  WHERE src_batch = 'T-X1-schedule';

-- ---------------------------------------------------------------------------
-- 5. 键映射 (旧键 -> UUID), 幂等 upsert
-- ---------------------------------------------------------------------------
INSERT INTO staging.key_map (domain, entity, old_key, new_uuid) VALUES
    ('TNET', 'schedule_plan', 'PLAN-0001', '11111111-1111-4111-8111-111111111101'),
    ('TNET', 'schedule_plan', 'PLAN-0002', '11111111-1111-4111-8111-111111111102'),
    ('TNET', 'schedule_plan', 'PLAN-0003', '11111111-1111-4111-8111-111111111103'),
    ('TNET', 'schedule_bom',  'BOM-0001',  '22222222-2222-4222-8222-222222222201'),
    ('TNET', 'schedule_bom',  'BOM-0002',  '22222222-2222-4222-8222-222222222202'),
    ('TNET', 'schedule_bom',  'BOM-0003',  '22222222-2222-4222-8222-222222222203'),
    ('TNET', 'schedule_bom',  'BOM-0004',  '22222222-2222-4222-8222-222222222204'),
    ('TNET', 'schedule_bom',  'BOM-0005',  '22222222-2222-4222-8222-222222222205'),
    ('TNET', 'schedule_check','CHK-0001',  '33333333-3333-4333-8333-333333333301'),
    ('TNET', 'schedule_check','CHK-0002',  '33333333-3333-4333-8333-333333333302'),
    ('TNET', 'schedule_check','CHK-0003',  '33333333-3333-4333-8333-333333333303')
ON CONFLICT (domain, entity, old_key) DO UPDATE
    SET new_uuid = EXCLUDED.new_uuid;

-- ---------------------------------------------------------------------------
-- 6. 导入 schedule_plan (3 行; 分片合并: PLAN-0001 由 2 个分片合并)
-- ---------------------------------------------------------------------------
INSERT INTO staging.schedule_plan
    (plan_id, plan_no, shard_no, shard_total, merged_from, product_code, line_code,
     plan_qty, plan_start, plan_end, status, src_batch)
VALUES
    ('11111111-1111-4111-8111-111111111101', 'PLAN-0001', 0, 1, ARRAY['shard-0','shard-1'],
     'P-1001', 'L-A', 1200.0000, '2024-06-01T00:00:00Z', '2024-06-03T00:00:00Z', 'RELEASED', 'T-X1-schedule'),
    ('11111111-1111-4111-8111-111111111102', 'PLAN-0002', 0, 1, ARRAY[]::text[],
     'P-1002', 'L-B', 800.0000, '2024-06-02T00:00:00Z', '2024-06-04T00:00:00Z', 'RELEASED', 'T-X1-schedule'),
    ('11111111-1111-4111-8111-111111111103', 'PLAN-0003', 0, 1, ARRAY[]::text[],
     'P-1003', 'L-C', 450.5000, '2024-06-03T00:00:00Z', '2024-06-05T00:00:00Z', 'DRAFT', 'T-X1-schedule');

-- ---------------------------------------------------------------------------
-- 7. 导入 schedule_bom (5 行)
-- ---------------------------------------------------------------------------
INSERT INTO staging.schedule_bom
    (bom_id, plan_id, parent_code, component_code, level_no, qty_per, unit, src_batch)
VALUES
    ('22222222-2222-4222-8222-222222222201', '11111111-1111-4111-8111-111111111101',
     'P-1001', 'C-2001', 0, 1.000000, 'PCS', 'T-X1-schedule'),
    ('22222222-2222-4222-8222-222222222202', '11111111-1111-4111-8111-111111111101',
     'P-1001', 'C-2002', 1, 2.500000, 'KG', 'T-X1-schedule'),
    ('22222222-2222-4222-8222-222222222203', '11111111-1111-4111-8111-111111111102',
     'P-1002', 'C-2003', 0, 1.000000, 'PCS', 'T-X1-schedule'),
    ('22222222-2222-4222-8222-222222222204', '11111111-1111-4111-8111-111111111102',
     'P-1002', 'C-2004', 1, 0.750000, 'KG', 'T-X1-schedule'),
    ('22222222-2222-4222-8222-222222222205', '11111111-1111-4111-8111-111111111103',
     'P-1003', 'C-2005', 0, 3.000000, 'M', 'T-X1-schedule');

-- ---------------------------------------------------------------------------
-- 8. 导入 schedule_check (3 行校验结果)
-- ---------------------------------------------------------------------------
INSERT INTO staging.schedule_check
    (check_id, plan_id, check_code, check_level, passed, message, src_batch)
VALUES
    ('33333333-3333-4333-8333-333333333301', '11111111-1111-4111-8111-111111111101',
     'BOM_COMPLETE', 'ERROR', true, 'BOM 展开完整', 'T-X1-schedule'),
    ('33333333-3333-4333-8333-333333333302', '11111111-1111-4111-8111-111111111102',
     'QTY_POSITIVE', 'ERROR', true, '计划数量为正', 'T-X1-schedule'),
    ('33333333-3333-4333-8333-333333333303', '11111111-1111-4111-8111-111111111103',
     'TIME_WINDOW', 'WARN', true, '时间窗合法', 'T-X1-schedule');

-- ---------------------------------------------------------------------------
-- 9. 行数校验: 与 manifest.json 的 row_count 一致, 否则回滚
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    v_plan  bigint;
    v_bom   bigint;
    v_check bigint;
BEGIN
    SELECT count(*) INTO v_plan  FROM staging.schedule_plan  WHERE src_batch = 'T-X1-schedule';
    SELECT count(*) INTO v_bom   FROM staging.schedule_bom   WHERE src_batch = 'T-X1-schedule';
    SELECT count(*) INTO v_check FROM staging.schedule_check WHERE src_batch = 'T-X1-schedule';

    IF v_plan <> 3 THEN
        RAISE EXCEPTION 'schedule_plan row_count mismatch: expected 3, got %', v_plan;
    END IF;
    IF v_bom <> 5 THEN
        RAISE EXCEPTION 'schedule_bom row_count mismatch: expected 5, got %', v_bom;
    END IF;
    IF v_check <> 3 THEN
        RAISE EXCEPTION 'schedule_check row_count mismatch: expected 3, got %', v_check;
    END IF;
END $$;

COMMIT;
