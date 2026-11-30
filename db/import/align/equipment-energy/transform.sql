-- T-X2-equipment-energy
-- 设备能源域 6 表 老库(legacy) -> 新库(align) 迁移脚本
-- 约定:
--   * 源 schema: legacy (只读)
--   * 目标 schema: align
--   * 所有主键/外键统一 UUID 重生, 通过 align.map_equipment_energy 映射表保持稳定
--   * 码值归一: 状态/类型/单位等枚举走 align.code_dict 归一
--   * 幂等: 全部使用 INSERT ... ON CONFLICT DO UPDATE / DO NOTHING

BEGIN;

-- ============================================================
-- 0. 基础设施: UUID 映射表 + 码值归一函数
-- ============================================================
CREATE SCHEMA IF NOT EXISTS align;

CREATE TABLE IF NOT EXISTS align.map_equipment_energy (
    entity      text        NOT NULL,          -- 实体名: equipment / energy_meter / ...
    legacy_id   text        NOT NULL,          -- 老库主键
    new_id      uuid        NOT NULL,          -- 新库 UUID
    migrated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_map_equipment_energy PRIMARY KEY (entity, legacy_id),
    CONSTRAINT uq_map_equipment_energy_new UNIQUE (entity, new_id)
);

-- 幂等取 UUID: 已映射则复用, 否则生成并登记
CREATE OR REPLACE FUNCTION align.fn_map_uuid(p_entity text, p_legacy_id text)
RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
    v_new_id uuid;
BEGIN
    IF p_legacy_id IS NULL OR btrim(p_legacy_id) = '' THEN
        RAISE EXCEPTION 'fn_map_uuid: legacy_id 不能为空 (entity=%)', p_entity;
    END IF;

    SELECT new_id INTO v_new_id
      FROM align.map_equipment_energy
     WHERE entity = p_entity AND legacy_id = p_legacy_id;

    IF v_new_id IS NULL THEN
        v_new_id := gen_random_uuid();
        INSERT INTO align.map_equipment_energy (entity, legacy_id, new_id)
        VALUES (p_entity, p_legacy_id, v_new_id)
        ON CONFLICT (entity, legacy_id) DO NOTHING;
        -- 并发下可能被别的会话先插入, 回读一次保证一致
        SELECT new_id INTO v_new_id
          FROM align.map_equipment_energy
         WHERE entity = p_entity AND legacy_id = p_legacy_id;
    END IF;

    RETURN v_new_id;
END;
$$;

-- 码值归一: 老库码值 -> 新库标准码值
CREATE TABLE IF NOT EXISTS align.code_dict (
    domain      text NOT NULL,   -- 码值域: equipment_status / energy_unit / meter_type ...
    legacy_code text NOT NULL,
    std_code    text NOT NULL,
    CONSTRAINT pk_code_dict PRIMARY KEY (domain, legacy_code)
);

INSERT INTO align.code_dict (domain, legacy_code, std_code) VALUES
    ('equipment_status', '0', 'IDLE'),
    ('equipment_status', '1', 'RUNNING'),
    ('equipment_status', '2', 'FAULT'),
    ('equipment_status', '3', 'MAINTENANCE'),
    ('equipment_status', '9', 'SCRAPPED'),
    ('equipment_status', 'RUN', 'RUNNING'),
    ('equipment_status', 'STOP', 'IDLE'),
    ('meter_type', 'E', 'ELECTRIC'),
    ('meter_type', 'W', 'WATER'),
    ('meter_type', 'G', 'GAS'),
    ('meter_type', 'S', 'STEAM'),
    ('meter_type', 'A', 'COMPRESSED_AIR'),
    ('energy_unit', 'kwh', 'KWH'),
    ('energy_unit', 'KWH', 'KWH'),
    ('energy_unit', 'm3', 'M3'),
    ('energy_unit', 't', 'TON'),
    ('energy_unit', 'GJ', 'GJ')
ON CONFLICT (domain, legacy_code) DO UPDATE SET std_code = EXCLUDED.std_code;

CREATE OR REPLACE FUNCTION align.fn_norm_code(p_domain text, p_legacy_code text, p_default text)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
    v_std text;
BEGIN
    IF p_legacy_code IS NULL OR btrim(p_legacy_code) = '' THEN
        RETURN p_default;
    END IF;

    SELECT std_code INTO v_std
      FROM align.code_dict
     WHERE domain = p_domain AND legacy_code = btrim(p_legacy_code);

    RETURN COALESCE(v_std, p_default);
END;
$$;

-- ============================================================
-- 1. 设备台账 equipment
-- ============================================================
CREATE TABLE IF NOT EXISTS align.equipment (
    id            uuid PRIMARY KEY,
    code          text NOT NULL,
    name          text NOT NULL,
    category      text,
    status        text NOT NULL DEFAULT 'IDLE',
    location      text,
    commissioned_at date,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_equipment_code UNIQUE (code)
);

INSERT INTO align.equipment (id, code, name, category, status, location, commissioned_at)
SELECT align.fn_map_uuid('equipment', s.eq_id),
       btrim(s.eq_code),
       COALESCE(NULLIF(btrim(s.eq_name), ''), btrim(s.eq_code)),
       NULLIF(btrim(s.eq_type), ''),
       align.fn_norm_code('equipment_status', s.eq_status, 'IDLE'),
       NULLIF(btrim(s.eq_loc), ''),
       s.eq_start_date
  FROM legacy.t_equipment s
 WHERE s.eq_id IS NOT NULL
ON CONFLICT (id) DO UPDATE
   SET code           = EXCLUDED.code,
       name           = EXCLUDED.name,
       category       = EXCLUDED.category,
       status         = EXCLUDED.status,
       location       = EXCLUDED.location,
       commissioned_at = EXCLUDED.commissioned_at,
       updated_at     = now();

-- ============================================================
-- 2. 设备分类 equipment_category
-- ============================================================
CREATE TABLE IF NOT EXISTS align.equipment_category (
    id         uuid PRIMARY KEY,
    code       text NOT NULL,
    name       text NOT NULL,
    parent_id  uuid REFERENCES align.equipment_category(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_equipment_category_code UNIQUE (code)
);

INSERT INTO align.equipment_category (id, code, name, parent_id)
SELECT align.fn_map_uuid('equipment_category', s.cat_id),
       btrim(s.cat_code),
       COALESCE(NULLIF(btrim(s.cat_name), ''), btrim(s.cat_code)),
       CASE WHEN s.parent_id IS NULL OR btrim(s.parent_id) = '' THEN NULL
            ELSE align.fn_map_uuid('equipment_category', s.parent_id) END
  FROM legacy.t_equipment_category s
 WHERE s.cat_id IS NOT NULL
ON CONFLICT (id) DO UPDATE
   SET code      = EXCLUDED.code,
       name      = EXCLUDED.name,
       parent_id = EXCLUDED.parent_id;

-- ============================================================
-- 3. 能源计量表 energy_meter
-- ============================================================
CREATE TABLE IF NOT EXISTS align.energy_meter (
    id           uuid PRIMARY KEY,
    code         text NOT NULL,
    name         text NOT NULL,
    meter_type   text NOT NULL DEFAULT 'ELECTRIC',
    unit         text NOT NULL DEFAULT 'KWH',
    equipment_id uuid REFERENCES align.equipment(id),
    multiplier   numeric(18,6) NOT NULL DEFAULT 1,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_energy_meter_code UNIQUE (code)
);

INSERT INTO align.energy_meter (id, code, name, meter_type, unit, equipment_id, multiplier)
SELECT align.fn_map_uuid('energy_meter', s.meter_id),
       btrim(s.meter_code),
       COALESCE(NULLIF(btrim(s.meter_name), ''), btrim(s.meter_code)),
       align.fn_norm_code('meter_type', s.meter_type, 'ELECTRIC'),
       align.fn_norm_code('energy_unit', s.meter_unit, 'KWH'),
       CASE WHEN s.eq_id IS NULL OR btrim(s.eq_id) = '' THEN NULL
            ELSE align.fn_map_uuid('equipment', s.eq_id) END,
       COALESCE(s.meter_ratio, 1)
  FROM legacy.t_energy_meter s
 WHERE s.meter_id IS NOT NULL
ON CONFLICT (id) DO UPDATE
   SET code         = EXCLUDED.code,
       name         = EXCLUDED.name,
       meter_type   = EXCLUDED.meter_type,
       unit         = EXCLUDED.unit,
       equipment_id = EXCLUDED.equipment_id,
       multiplier   = EXCLUDED.multiplier,
       updated_at   = now();

-- ============================================================
-- 4. 能源读数 energy_reading
-- ============================================================
CREATE TABLE IF NOT EXISTS align.energy_reading (
    id           uuid PRIMARY KEY,
    meter_id     uuid NOT NULL REFERENCES align.energy_meter(id),
    reading_at   timestamptz NOT NULL,
    value        numeric(18,6) NOT NULL,
    quality      text NOT NULL DEFAULT 'GOOD',
    created_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_energy_reading UNIQUE (meter_id, reading_at)
);

INSERT INTO align.energy_reading (id, meter_id, reading_at, value, quality)
SELECT align.fn_map_uuid('energy_reading', s.read_id),
       align.fn_map_uuid('energy_meter', s.meter_id),
       s.read_time,
       s.read_value,
       align.fn_norm_code('reading_quality', s.read_flag, 'GOOD')
  FROM legacy.t_energy_reading s
 WHERE s.read_id IS NOT NULL
   AND s.meter_id IS NOT NULL
   AND s.read_time IS NOT NULL
   AND s.read_value IS NOT NULL
ON CONFLICT (id) DO UPDATE
   SET meter_id   = EXCLUDED.meter_id,
       reading_at = EXCLUDED.reading_at,
       value      = EXCLUDED.value,
       quality    = EXCLUDED.quality;

-- ============================================================
-- 5. 能耗统计 energy_consumption
-- ============================================================
CREATE TABLE IF NOT EXISTS align.energy_consumption (
    id           uuid PRIMARY KEY,
    equipment_id uuid REFERENCES align.equipment(id),
    meter_id     uuid REFERENCES align.energy_meter(id),
    period_start timestamptz NOT NULL,
    period_end   timestamptz NOT NULL,
    amount       numeric(18,6) NOT NULL,
    unit         text NOT NULL DEFAULT 'KWH',
    created_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_energy_consumption UNIQUE (meter_id, period_start, period_end)
);

INSERT INTO align.energy_consumption (id, equipment_id, meter_id, period_start, period_end, amount, unit)
SELECT align.fn_map_uuid('energy_consumption', s.cons_id),
       CASE WHEN s.eq_id IS NULL OR btrim(s.eq_id) = '' THEN NULL
            ELSE align.fn_map_uuid('equipment', s.eq_id) END,
       CASE WHEN s.meter_id IS NULL OR btrim(s.meter_id) = '' THEN NULL
            ELSE align.fn_map_uuid('energy_meter', s.meter_id) END,
       s.period_begin,
       s.period_end,
       s.cons_amount,
       align.fn_norm_code('energy_unit', s.cons_unit, 'KWH')
  FROM legacy.t_energy_consumption s
 WHERE s.cons_id IS NOT NULL
   AND s.period_begin IS NOT NULL
   AND s.period_end IS NOT NULL
   AND s.cons_amount IS NOT NULL
ON CONFLICT (id) DO UPDATE
   SET equipment_id = EXCLUDED.equipment_id,
       meter_id     = EXCLUDED.meter_id,
       period_start = EXCLUDED.period_start,
       period_end   = EXCLUDED.period_end,
       amount       = EXCLUDED.amount,
       unit         = EXCLUDED.unit;

-- ============================================================
-- 6. 设备维护记录 equipment_maintenance
-- ============================================================
CREATE TABLE IF NOT EXISTS align.equipment_maintenance (
    id           uuid PRIMARY KEY,
    equipment_id uuid NOT NULL REFERENCES align.equipment(id),
    maint_type   text NOT NULL DEFAULT 'ROUTINE',
    started_at   timestamptz NOT NULL,
    finished_at  timestamptz,
    cost         numeric(18,2),
    remark       text,
    created_at   timestamptz NOT NULL DEFAULT now()
);

INSERT INTO align.equipment_maintenance (id, equipment_id, maint_type, started_at, finished_at, cost, remark)
SELECT align.fn_map_uuid('equipment_maintenance', s.maint_id),
       align.fn_map_uuid('equipment', s.eq_id),
       align.fn_norm_code('maint_type', s.maint_type, 'ROUTINE'),
       s.maint_begin,
       s.maint_end,
       s.maint_cost,
       NULLIF(btrim(s.maint_memo), '')
  FROM legacy.t_equipment_maintenance s
 WHERE s.maint_id IS NOT NULL
   AND s.eq_id IS NOT NULL
   AND s.maint_begin IS NOT NULL
ON CONFLICT (id) DO UPDATE
   SET equipment_id = EXCLUDED.equipment_id,
       maint_type   = EXCLUDED.maint_type,
       started_at   = EXCLUDED.started_at,
       finished_at  = EXCLUDED.finished_at,
       cost         = EXCLUDED.cost,
       remark       = EXCLUDED.remark;

COMMIT;
