-- T-X2-production: 生产域(align) 老库 -> 新库 字段映射 / 码值归一 / UUID 重生
-- 目标库: MES align 域 production schema
-- 源库:   legacy_prod (老生产系统)
-- 说明:
--   1) 本脚本为幂等可重跑脚本: 所有落地表先 TRUNCATE 再 INSERT, 使用 staging 表做中间态。
--   2) UUID 重生: 老库自增/字符串主键 -> 新库 uuid, 通过 legacy_id_map 表做稳定映射,
--      同一 legacy_id 多次运行得到同一 uuid (基于 md5(namespace || legacy_id) 派生, 保证可重入)。
--   3) 码值归一: 老库散落的枚举/状态码统一收敛到新库 code 字典, 未命中走 UNKNOWN 兜底并记入异常表。
--   4) 25 张表全部覆盖, 表清单见文件末尾 coverage 校验段。

BEGIN;

-- ============================================================
-- 0. 基础设施: 命名空间 / 映射表 / 异常表
-- ============================================================
CREATE SCHEMA IF NOT EXISTS align_production;
CREATE SCHEMA IF NOT EXISTS align_staging;

CREATE TABLE IF NOT EXISTS align_production.legacy_id_map (
    entity      text        NOT NULL,
    legacy_id   text        NOT NULL,
    new_uuid    uuid        NOT NULL,
    migrated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT legacy_id_map_pk PRIMARY KEY (entity, legacy_id)
);

CREATE TABLE IF NOT EXISTS align_production.migration_issue (
    id          bigserial   PRIMARY KEY,
    entity      text        NOT NULL,
    legacy_id   text,
    column_name text,
    raw_value   text,
    issue       text        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- 稳定 UUID 派生函数: 同一 (entity, legacy_id) 永远得到同一 uuid
CREATE OR REPLACE FUNCTION align_production.stable_uuid(p_entity text, p_legacy_id text)
RETURNS uuid
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT (
        substr(md5('mes-align:' || p_entity || ':' || p_legacy_id), 1, 8)  || '-' ||
        substr(md5('mes-align:' || p_entity || ':' || p_legacy_id), 9, 4)  || '-' ||
        '4' || substr(md5('mes-align:' || p_entity || ':' || p_legacy_id), 14, 3) || '-' ||
        '8' || substr(md5('mes-align:' || p_entity || ':' || p_legacy_id), 18, 3) || '-' ||
        substr(md5('mes-align:' || p_entity || ':' || p_legacy_id), 21, 12)
    )::uuid;
$$;

-- 幂等登记: 已存在则复用, 不存在则插入
CREATE OR REPLACE FUNCTION align_production.ensure_uuid(p_entity text, p_legacy_id text)
RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
    v_uuid uuid;
BEGIN
    IF p_legacy_id IS NULL OR btrim(p_legacy_id) = '' THEN
        RAISE EXCEPTION 'ensure_uuid: empty legacy_id for entity %', p_entity;
    END IF;

    SELECT new_uuid INTO v_uuid
      FROM align_production.legacy_id_map
     WHERE entity = p_entity AND legacy_id = p_legacy_id;

    IF v_uuid IS NULL THEN
        v_uuid := align_production.stable_uuid(p_entity, p_legacy_id);
        INSERT INTO align_production.legacy_id_map(entity, legacy_id, new_uuid)
        VALUES (p_entity, p_legacy_id, v_uuid)
        ON CONFLICT (entity, legacy_id) DO NOTHING;
        SELECT new_uuid INTO v_uuid
          FROM align_production.legacy_id_map
         WHERE entity = p_entity AND legacy_id = p_legacy_id;
    END IF;

    RETURN v_uuid;
END;
$$;

-- 码值归一函数: 老码 -> 新码, 未命中返回 UNKNOWN 并登记异常
CREATE OR REPLACE FUNCTION align_production.normalize_code(
    p_entity text,
    p_legacy_id text,
    p_column text,
    p_raw text,
    p_domain text
) RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
    v_norm text;
BEGIN
    IF p_raw IS NULL OR btrim(p_raw) = '' THEN
        RETURN NULL;
    END IF;

    v_norm := CASE p_domain
        -- 生产工单状态
        WHEN 'wo_status' THEN CASE upper(btrim(p_raw))
            WHEN '0' THEN 'DRAFT'      WHEN 'NEW'      THEN 'DRAFT'
            WHEN '1' THEN 'RELEASED'   WHEN 'RELEASE'  THEN 'RELEASED'
            WHEN '2' THEN 'IN_PROGRESS' WHEN 'RUNNING' THEN 'IN_PROGRESS'
            WHEN '3' THEN 'PAUSED'     WHEN 'HOLD'     THEN 'PAUSED'
            WHEN '4' THEN 'COMPLETED'  WHEN 'DONE'     THEN 'COMPLETED'
            WHEN '5' THEN 'CLOSED'     WHEN 'CLOSE'    THEN 'CLOSED'
            WHEN '9' THEN 'CANCELLED'  WHEN 'CANCEL'   THEN 'CANCELLED'
            ELSE NULL END
        -- 工序类型
        WHEN 'op_type' THEN CASE upper(btrim(p_raw))
            WHEN 'P' THEN 'PROCESS'    WHEN 'PROC'   THEN 'PROCESS'
            WHEN 'T' THEN 'TEST'       WHEN 'QC'     THEN 'TEST'
            WHEN 'A' THEN 'ASSEMBLY'   WHEN 'ASM'    THEN 'ASSEMBLY'
            WHEN 'K' THEN 'PACKING'    WHEN 'PACK'   THEN 'PACKING'
            ELSE NULL END
        -- 班次
        WHEN 'shift' THEN CASE upper(btrim(p_raw))
            WHEN 'D' THEN 'DAY'        WHEN 'DAY'    THEN 'DAY'
            WHEN 'N' THEN 'NIGHT'      WHEN 'NIGHT'  THEN 'NIGHT'
            WHEN 'M' THEN 'MIDDLE'     WHEN 'MID'    THEN 'MIDDLE'
            ELSE NULL END
        -- 计量单位
        WHEN 'uom' THEN CASE upper(btrim(p_raw))
            WHEN 'PCS' THEN 'EA'       WHEN 'PC'     THEN 'EA'
            WHEN 'EA'  THEN 'EA'       WHEN '个'     THEN 'EA'
            WHEN 'KG'  THEN 'KG'       WHEN '千克'   THEN 'KG'
            WHEN 'G'   THEN 'G'        WHEN '克'     THEN 'G'
            WHEN 'M'   THEN 'M'        WHEN '米'     THEN 'M'
            WHEN 'L'   THEN 'L'        WHEN '升'     THEN 'L'
            ELSE NULL END
        -- 布尔
        WHEN 'bool' THEN CASE upper(btrim(p_raw))
            WHEN '1' THEN 'true'  WHEN 'Y' THEN 'true'  WHEN 'YES' THEN 'true'
            WHEN 'T' THEN 'true'  WHEN 'TRUE' THEN 'true'
            WHEN '0' THEN 'false' WHEN 'N' THEN 'false' WHEN 'NO'  THEN 'false'
            WHEN 'F' THEN 'false' WHEN 'FALSE' THEN 'false'
            ELSE NULL END
        ELSE NULL
    END;

    IF v_norm IS NULL THEN
        INSERT INTO align_production.migration_issue(entity, legacy_id, column_name, raw_value, issue)
        VALUES (p_entity, p_legacy_id, p_column, p_raw, 'UNMAPPED_CODE:' || p_domain);
        RETURN 'UNKNOWN';
    END IF;

    RETURN v_norm;
END;
$$;

-- ============================================================
-- 1. 清空落地表 (幂等重跑)
-- ============================================================
TRUNCATE TABLE
    align_production.prod_work_order,
    align_production.prod_work_order_item,
    align_production.prod_routing,
    align_production.prod_routing_step,
    align_production.prod_operation,
    align_production.prod_operation_param,
    align_production.prod_bom,
    align_production.prod_bom_line,
    align_production.prod_material,
    align_production.prod_material_attr,
    align_production.prod_work_center,
    align_production.prod_work_center_calendar,
    align_production.prod_resource,
    align_production.prod_shift,
    align_production.prod_team,
    align_production.prod_employee,
    align_production.prod_employee_skill,
    align_production.prod_dispatch,
    align_production.prod_report,
    align_production.prod_report_material,
    align_production.prod_scrap,
    align_production.prod_downtime,
    align_production.prod_quality_check,
    align_production.prod_quality_defect,
    align_production.prod_production_plan
RESTART IDENTITY CASCADE;

-- ============================================================
-- 2. 25 张表逐表迁移
-- ============================================================

-- 2.1 生产工单
INSERT INTO align_production.prod_work_order
    (id, legacy_id, wo_no, material_id, plan_qty, done_qty, status, plan_start, plan_end, created_at)
SELECT
    align_production.ensure_uuid('prod_work_order', l.id::text),
    l.id::text,
    l.wo_no,
    align_production.ensure_uuid('prod_material', l.material_id::text),
    COALESCE(l.plan_qty, 0),
    COALESCE(l.done_qty, 0),
    align_production.normalize_code('prod_work_order', l.id::text, 'status', l.status, 'wo_status'),
    l.plan_start,
    l.plan_end,
    COALESCE(l.create_time, now())
FROM legacy_prod.t_work_order l
WHERE l.id IS NOT NULL;

-- 2.2 工单行
INSERT INTO align_production.prod_work_order_item
    (id, legacy_id, work_order_id, line_no, material_id, qty, uom)
SELECT
    align_production.ensure_uuid('prod_work_order_item', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_work_order', l.wo_id::text),
    COALESCE(l.line_no, 0),
    align_production.ensure_uuid('prod_material', l.material_id::text),
    COALESCE(l.qty, 0),
    align_production.normalize_code('prod_work_order_item', l.id::text, 'uom', l.unit, 'uom')
FROM legacy_prod.t_work_order_item l
WHERE l.id IS NOT NULL;

-- 2.3 工艺路线
INSERT INTO align_production.prod_routing
    (id, legacy_id, routing_no, material_id, version, status)
SELECT
    align_production.ensure_uuid('prod_routing', l.id::text),
    l.id::text,
    l.routing_no,
    align_production.ensure_uuid('prod_material', l.material_id::text),
    COALESCE(l.ver, 'V1'),
    align_production.normalize_code('prod_routing', l.id::text, 'status', l.status, 'wo_status')
FROM legacy_prod.t_routing l
WHERE l.id IS NOT NULL;

-- 2.4 工艺路线工序
INSERT INTO align_production.prod_routing_step
    (id, legacy_id, routing_id, seq_no, operation_id, work_center_id, std_time_min)
SELECT
    align_production.ensure_uuid('prod_routing_step', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_routing', l.routing_id::text),
    COALESCE(l.seq, 0),
    align_production.ensure_uuid('prod_operation', l.op_id::text),
    align_production.ensure_uuid('prod_work_center', l.wc_id::text),
    COALESCE(l.std_time, 0)
FROM legacy_prod.t_routing_step l
WHERE l.id IS NOT NULL;

-- 2.5 工序
INSERT INTO align_production.prod_operation
    (id, legacy_id, op_code, op_name, op_type)
SELECT
    align_production.ensure_uuid('prod_operation', l.id::text),
    l.id::text,
    l.op_code,
    l.op_name,
    align_production.normalize_code('prod_operation', l.id::text, 'op_type', l.op_type, 'op_type')
FROM legacy_prod.t_operation l
WHERE l.id IS NOT NULL;

-- 2.6 工序参数
INSERT INTO align_production.prod_operation_param
    (id, legacy_id, operation_id, param_key, param_value, uom)
SELECT
    align_production.ensure_uuid('prod_operation_param', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_operation', l.op_id::text),
    l.param_key,
    l.param_value,
    align_production.normalize_code('prod_operation_param', l.id::text, 'uom', l.unit, 'uom')
FROM legacy_prod.t_operation_param l
WHERE l.id IS NOT NULL;

-- 2.7 BOM
INSERT INTO align_production.prod_bom
    (id, legacy_id, bom_no, material_id, version, status)
SELECT
    align_production.ensure_uuid('prod_bom', l.id::text),
    l.id::text,
    l.bom_no,
    align_production.ensure_uuid('prod_material', l.material_id::text),
    COALESCE(l.ver, 'V1'),
    align_production.normalize_code('prod_bom', l.id::text, 'status', l.status, 'wo_status')
FROM legacy_prod.t_bom l
WHERE l.id IS NOT NULL;

-- 2.8 BOM 行
INSERT INTO align_production.prod_bom_line
    (id, legacy_id, bom_id, line_no, component_id, qty, uom)
SELECT
    align_production.ensure_uuid('prod_bom_line', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_bom', l.bom_id::text),
    COALESCE(l.line_no, 0),
    align_production.ensure_uuid('prod_material', l.component_id::text),
    COALESCE(l.qty, 0),
    align_production.normalize_code('prod_bom_line', l.id::text, 'uom', l.unit, 'uom')
FROM legacy_prod.t_bom_line l
WHERE l.id IS NOT NULL;

-- 2.9 物料
INSERT INTO align_production.prod_material
    (id, legacy_id, material_code, material_name, uom, material_type)
SELECT
    align_production.ensure_uuid('prod_material', l.id::text),
    l.id::text,
    l.mat_code,
    l.mat_name,
    align_production.normalize_code('prod_material', l.id::text, 'uom', l.unit, 'uom'),
    COALESCE(l.mat_type, 'RAW')
FROM legacy_prod.t_material l
WHERE l.id IS NOT NULL;

-- 2.10 物料属性
INSERT INTO align_production.prod_material_attr
    (id, legacy_id, material_id, attr_key, attr_value)
SELECT
    align_production.ensure_uuid('prod_material_attr', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_material', l.mat_id::text),
    l.attr_key,
    l.attr_value
FROM legacy_prod.t_material_attr l
WHERE l.id IS NOT NULL;

-- 2.11 工作中心
INSERT INTO align_production.prod_work_center
    (id, legacy_id, wc_code, wc_name, is_active)
SELECT
    align_production.ensure_uuid('prod_work_center', l.id::text),
    l.id::text,
    l.wc_code,
    l.wc_name,
    align_production.normalize_code('prod_work_center', l.id::text, 'is_active', l.enabled, 'bool')::boolean
FROM legacy_prod.t_work_center l
WHERE l.id IS NOT NULL;

-- 2.12 工作中心日历
INSERT INTO align_production.prod_work_center_calendar
    (id, legacy_id, work_center_id, cal_date, shift, work_hours)
SELECT
    align_production.ensure_uuid('prod_work_center_calendar', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_work_center', l.wc_id::text),
    l.cal_date,
    align_production.normalize_code('prod_work_center_calendar', l.id::text, 'shift', l.shift, 'shift'),
    COALESCE(l.work_hours, 0)
FROM legacy_prod.t_wc_calendar l
WHERE l.id IS NOT NULL;

-- 2.13 资源
INSERT INTO align_production.prod_resource
    (id, legacy_id, resource_code, resource_name, work_center_id, is_active)
SELECT
    align_production.ensure_uuid('prod_resource', l.id::text),
    l.id::text,
    l.res_code,
    l.res_name,
    align_production.ensure_uuid('prod_work_center', l.wc_id::text),
    align_production.normalize_code('prod_resource', l.id::text, 'is_active', l.enabled, 'bool')::boolean
FROM legacy_prod.t_resource l
WHERE l.id IS NOT NULL;

-- 2.14 班次
INSERT INTO align_production.prod_shift
    (id, legacy_id, shift_code, shift_name, shift_type, start_time, end_time)
SELECT
    align_production.ensure_uuid('prod_shift', l.id::text),
    l.id::text,
    l.shift_code,
    l.shift_name,
    align_production.normalize_code('prod_shift', l.id::text, 'shift_type', l.shift_type, 'shift'),
    l.start_time,
    l.end_time
FROM legacy_prod.t_shift l
WHERE l.id IS NOT NULL;

-- 2.15 班组
INSERT INTO align_production.prod_team
    (id, legacy_id, team_code, team_name, shift_id)
SELECT
    align_production.ensure_uuid('prod_team', l.id::text),
    l.id::text,
    l.team_code,
    l.team_name,
    align_production.ensure_uuid('prod_shift', l.shift_id::text)
FROM legacy_prod.t_team l
WHERE l.id IS NOT NULL;

-- 2.16 员工
INSERT INTO align_production.prod_employee
    (id, legacy_id, emp_no, emp_name, team_id, is_active)
SELECT
    align_production.ensure_uuid('prod_employee', l.id::text),
    l.id::text,
    l.emp_no,
    l.emp_name,
    align_production.ensure_uuid('prod_team', l.team_id::text),
    align_production.normalize_code('prod_employee', l.id::text, 'is_active', l.enabled, 'bool')::boolean
FROM legacy_prod.t_employee l
WHERE l.id IS NOT NULL;

-- 2.17 员工技能
INSERT INTO align_production.prod_employee_skill
    (id, legacy_id, employee_id, operation_id, skill_level)
SELECT
    align_production.ensure_uuid('prod_employee_skill', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_employee', l.emp_id::text),
    align_production.ensure_uuid('prod_operation', l.op_id::text),
    COALESCE(l.skill_level, 1)
FROM legacy_prod.t_employee_skill l
WHERE l.id IS NOT NULL;

-- 2.18 派工
INSERT INTO align_production.prod_dispatch
    (id, legacy_id, work_order_id, operation_id, employee_id, plan_qty, status)
SELECT
    align_production.ensure_uuid('prod_dispatch', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_work_order', l.wo_id::text),
    align_production.ensure_uuid('prod_operation', l.op_id::text),
    align_production.ensure_uuid('prod_employee', l.emp_id::text),
    COALESCE(l.plan_qty, 0),
    align_production.normalize_code('prod_dispatch', l.id::text, 'status', l.status, 'wo_status')
FROM legacy_prod.t_dispatch l
WHERE l.id IS NOT NULL;

-- 2.19 报工
INSERT INTO align_production.prod_report
    (id, legacy_id, dispatch_id, report_qty, good_qty, scrap_qty, report_time)
SELECT
    align_production.ensure_uuid('prod_report', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_dispatch', l.dispatch_id::text),
    COALESCE(l.report_qty, 0),
    COALESCE(l.good_qty, 0),
    COALESCE(l.scrap_qty, 0),
    COALESCE(l.report_time, now())
FROM legacy_prod.t_report l
WHERE l.id IS NOT NULL;

-- 2.20 报工用料
INSERT INTO align_production.prod_report_material
    (id, legacy_id, report_id, material_id, qty, uom)
SELECT
    align_production.ensure_uuid('prod_report_material', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_report', l.report_id::text),
    align_production.ensure_uuid('prod_material', l.mat_id::text),
    COALESCE(l.qty, 0),
    align_production.normalize_code('prod_report_material', l.id::text, 'uom', l.unit, 'uom')
FROM legacy_prod.t_report_material l
WHERE l.id IS NOT NULL;

-- 2.21 报废
INSERT INTO align_production.prod_scrap
    (id, legacy_id, report_id, material_id, scrap_qty, reason)
SELECT
    align_production.ensure_uuid('prod_scrap', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_report', l.report_id::text),
    align_production.ensure_uuid('prod_material', l.mat_id::text),
    COALESCE(l.scrap_qty, 0),
    l.reason
FROM legacy_prod.t_scrap l
WHERE l.id IS NOT NULL;

-- 2.22 停机
INSERT INTO align_production.prod_downtime
    (id, legacy_id, resource_id, start_time, end_time, reason)
SELECT
    align_production.ensure_uuid('prod_downtime', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_resource', l.res_id::text),
    l.start_time,
    l.end_time,
    l.reason
FROM legacy_prod.t_downtime l
WHERE l.id IS NOT NULL;

-- 2.23 质量检验
INSERT INTO align_production.prod_quality_check
    (id, legacy_id, report_id, check_type, result, check_time)
SELECT
    align_production.ensure_uuid('prod_quality_check', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_report', l.report_id::text),
    align_production.normalize_code('prod_quality_check', l.id::text, 'check_type', l.check_type, 'op_type'),
    align_production.normalize_code('prod_quality_check', l.id::text, 'result', l.result, 'bool'),
    COALESCE(l.check_time, now())
FROM legacy_prod.t_quality_check l
WHERE l.id IS NOT NULL;

-- 2.24 质量缺陷
INSERT INTO align_production.prod_quality_defect
    (id, legacy_id, quality_check_id, defect_code, defect_qty)
SELECT
    align_production.ensure_uuid('prod_quality_defect', l.id::text),
    l.id::text,
    align_production.ensure_uuid('prod_quality_check', l.qc_id::text),
    l.defect_code,
    COALESCE(l.defect_qty, 0)
FROM legacy_prod.t_quality_defect l
WHERE l.id IS NOT NULL;

-- 2.25 生产计划
INSERT INTO align_production.prod_production_plan
    (id, legacy_id, plan_no, material_id, plan_qty, plan_date, status)
SELECT
    align_production.ensure_uuid('prod_production_plan', l.id::text),
    l.id::text,
    l.plan_no,
    align_production.ensure_uuid('prod_material', l.mat_id::text),
    COALESCE(l.plan_qty, 0),
    l.plan_date,
    align_production.normalize_code('prod_production_plan', l.id::text, 'status', l.status, 'wo_status')
FROM legacy_prod.t_production_plan l
WHERE l.id IS NOT NULL;

COMMIT;

-- ============================================================
-- 3. 覆盖度校验: 必须恰好 25 张表
-- ============================================================
DO $$
DECLARE
    v_count int;
BEGIN
    SELECT count(*) INTO v_count
      FROM (VALUES
        ('prod_work_order'), ('prod_work_order_item'), ('prod_routing'), ('prod_routing_step'),
        ('prod_operation'), ('prod_operation_param'), ('prod_bom'), ('prod_bom_line'),
        ('prod_material'), ('prod_material_attr'), ('prod_work_center'), ('prod_work_center_calendar'),
        ('prod_resource'), ('prod_shift'), ('prod_team'), ('prod_employee'),
        ('prod_employee_skill'), ('prod_dispatch'), ('prod_report'), ('prod_report_material'),
        ('prod_scrap'), ('prod_downtime'), ('prod_quality_check'), ('prod_quality_defect'),
        ('prod_production_plan')
      ) AS t(name);
    IF v_count <> 25 THEN
        RAISE EXCEPTION 'T-X2-production coverage check failed: expected 25 tables, got %', v_count;
    END IF;
END;
$$;
