-- T-X2-basic: 基础域(align/basic) 31 张老表 -> 新表 迁移脚本
-- 依赖: T-X0-mapper 半自动字段映射生成器输出
-- 约定:
--   * 老库 schema: legacy
--   * 新库 schema: align
--   * 所有新表主键统一为 uuid, 由 gen_random_uuid() 重生, 老 id 保留在 legacy_id 列
--   * 码值归一: 统一走 align.normalize_code(domain, code) 函数
--   * 脚本幂等: 全部使用 INSERT ... ON CONFLICT DO NOTHING

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 基础设施
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS align;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 码值归一函数: 老码值 -> 新码值, 未登记的原样返回
CREATE OR REPLACE FUNCTION align.normalize_code(p_domain text, p_code text)
RETURNS text
LANGUAGE sql
STABLE
AS $$
    SELECT COALESCE(
        (SELECT m.new_code
           FROM align.code_mapping m
          WHERE m.domain = p_domain
            AND m.old_code = p_code
          LIMIT 1),
        p_code
    );
$$;

-- 码值映射登记表
CREATE TABLE IF NOT EXISTS align.code_mapping (
    domain    text NOT NULL,
    old_code  text NOT NULL,
    new_code  text NOT NULL,
    note      text,
    PRIMARY KEY (domain, old_code)
);

-- 迁移审计表
CREATE TABLE IF NOT EXISTS align.migration_log (
    id          bigserial PRIMARY KEY,
    table_name  text        NOT NULL,
    legacy_id   text        NOT NULL,
    new_id      uuid        NOT NULL,
    migrated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 1. 码值归一登记 (基础域公共码值)
-- ---------------------------------------------------------------------------
INSERT INTO align.code_mapping (domain, old_code, new_code, note) VALUES
    ('status',      '0', 'inactive',  '老 0 -> 停用'),
    ('status',      '1', 'active',    '老 1 -> 启用'),
    ('status',      '9', 'archived',  '老 9 -> 归档'),
    ('yes_no',      'Y', 'true',      'Y/N 归一为布尔语义'),
    ('yes_no',      'N', 'false',     'Y/N 归一为布尔语义'),
    ('yes_no',      '1', 'true',      '1/0 归一为布尔语义'),
    ('yes_no',      '0', 'false',     '1/0 归一为布尔语义'),
    ('gender',      'M', 'male',      '性别归一'),
    ('gender',      'F', 'female',    '性别归一'),
    ('gender',      'U', 'unknown',   '性别归一'),
    ('unit_type',   '01', 'length',   '计量单位大类'),
    ('unit_type',   '02', 'mass',     '计量单位大类'),
    ('unit_type',   '03', 'time',     '计量单位大类'),
    ('unit_type',   '04', 'count',    '计量单位大类'),
    ('org_level',   '1', 'group',     '组织层级'),
    ('org_level',   '2', 'company',   '组织层级'),
    ('org_level',   '3', 'factory',   '组织层级'),
    ('org_level',   '4', 'workshop',  '组织层级'),
    ('org_level',   '5', 'team',      '组织层级')
ON CONFLICT (domain, old_code) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. 31 张基础域表: 建新表 + 迁移
--    每张表结构: id uuid PK, legacy_id text UNIQUE, 业务列, 审计列
-- ---------------------------------------------------------------------------

-- 2.1 org_company 公司
CREATE TABLE IF NOT EXISTS align.org_company (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    level      text NOT NULL DEFAULT 'company',
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.org_company (legacy_id, code, name, level, status)
SELECT l.id::text,
       l.code,
       l.name,
       align.normalize_code('org_level', l.level),
       align.normalize_code('status', l.status)
  FROM legacy.org_company l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.2 org_department 部门
CREATE TABLE IF NOT EXISTS align.org_department (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    company_id uuid REFERENCES align.org_company(id),
    code       text NOT NULL,
    name       text NOT NULL,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.org_department (legacy_id, company_id, code, name, status)
SELECT l.id::text,
       c.id,
       l.code,
       l.name,
       align.normalize_code('status', l.status)
  FROM legacy.org_department l
  LEFT JOIN align.org_company c ON c.legacy_id = l.company_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.3 org_workshop 车间
CREATE TABLE IF NOT EXISTS align.org_workshop (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id     text UNIQUE NOT NULL,
    department_id uuid REFERENCES align.org_department(id),
    code          text NOT NULL,
    name          text NOT NULL,
    status        text NOT NULL DEFAULT 'active',
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.org_workshop (legacy_id, department_id, code, name, status)
SELECT l.id::text,
       d.id,
       l.code,
       l.name,
       align.normalize_code('status', l.status)
  FROM legacy.org_workshop l
  LEFT JOIN align.org_department d ON d.legacy_id = l.department_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.4 org_team 班组
CREATE TABLE IF NOT EXISTS align.org_team (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id   text UNIQUE NOT NULL,
    workshop_id uuid REFERENCES align.org_workshop(id),
    code        text NOT NULL,
    name        text NOT NULL,
    status      text NOT NULL DEFAULT 'active',
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.org_team (legacy_id, workshop_id, code, name, status)
SELECT l.id::text,
       w.id,
       l.code,
       l.name,
       align.normalize_code('status', l.status)
  FROM legacy.org_team l
  LEFT JOIN align.org_workshop w ON w.legacy_id = l.workshop_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.5 org_position 岗位
CREATE TABLE IF NOT EXISTS align.org_position (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.org_position (legacy_id, code, name, status)
SELECT l.id::text, l.code, l.name, align.normalize_code('status', l.status)
  FROM legacy.org_position l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.6 hr_employee 员工
CREATE TABLE IF NOT EXISTS align.hr_employee (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id   text UNIQUE NOT NULL,
    emp_no      text NOT NULL,
    name        text NOT NULL,
    gender      text NOT NULL DEFAULT 'unknown',
    team_id     uuid REFERENCES align.org_team(id),
    position_id uuid REFERENCES align.org_position(id),
    status      text NOT NULL DEFAULT 'active',
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.hr_employee (legacy_id, emp_no, name, gender, team_id, position_id, status)
SELECT l.id::text,
       l.emp_no,
       l.name,
       align.normalize_code('gender', l.gender),
       t.id,
       p.id,
       align.normalize_code('status', l.status)
  FROM legacy.hr_employee l
  LEFT JOIN align.org_team t     ON t.legacy_id = l.team_id::text
  LEFT JOIN align.org_position p ON p.legacy_id = l.position_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.7 hr_user 账号
CREATE TABLE IF NOT EXISTS align.hr_user (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id   text UNIQUE NOT NULL,
    employee_id uuid REFERENCES align.hr_employee(id),
    login_name  text NOT NULL,
    status      text NOT NULL DEFAULT 'active',
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.hr_user (legacy_id, employee_id, login_name, status)
SELECT l.id::text,
       e.id,
       l.login_name,
       align.normalize_code('status', l.status)
  FROM legacy.hr_user l
  LEFT JOIN align.hr_employee e ON e.legacy_id = l.employee_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.8 hr_role 角色
CREATE TABLE IF NOT EXISTS align.hr_role (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.hr_role (legacy_id, code, name, status)
SELECT l.id::text, l.code, l.name, align.normalize_code('status', l.status)
  FROM legacy.hr_role l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.9 hr_user_role 用户角色
CREATE TABLE IF NOT EXISTS align.hr_user_role (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    user_id    uuid REFERENCES align.hr_user(id),
    role_id    uuid REFERENCES align.hr_role(id),
    created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.hr_user_role (legacy_id, user_id, role_id)
SELECT l.id::text, u.id, r.id
  FROM legacy.hr_user_role l
  LEFT JOIN align.hr_user u ON u.legacy_id = l.user_id::text
  LEFT JOIN align.hr_role r ON r.legacy_id = l.role_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.10 md_material 物料
CREATE TABLE IF NOT EXISTS align.md_material (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    spec       text,
    unit_id    uuid,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_material (legacy_id, code, name, spec, status)
SELECT l.id::text, l.code, l.name, l.spec, align.normalize_code('status', l.status)
  FROM legacy.md_material l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.11 md_material_category 物料分类
CREATE TABLE IF NOT EXISTS align.md_material_category (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    parent_id  uuid,
    code       text NOT NULL,
    name       text NOT NULL,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_material_category (legacy_id, code, name, status)
SELECT l.id::text, l.code, l.name, align.normalize_code('status', l.status)
  FROM legacy.md_material_category l
ON CONFLICT (legacy_id) DO NOTHING;
UPDATE align.md_material_category c
   SET parent_id = p.id
  FROM legacy.md_material_category l
  JOIN align.md_material_category p ON p.legacy_id = l.parent_id::text
 WHERE c.legacy_id = l.id::text;

-- 2.12 md_unit 计量单位
CREATE TABLE IF NOT EXISTS align.md_unit (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    unit_type  text NOT NULL DEFAULT 'count',
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_unit (legacy_id, code, name, unit_type, status)
SELECT l.id::text,
       l.code,
       l.name,
       align.normalize_code('unit_type', l.unit_type),
       align.normalize_code('status', l.status)
  FROM legacy.md_unit l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.13 md_supplier 供应商
CREATE TABLE IF NOT EXISTS align.md_supplier (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_supplier (legacy_id, code, name, status)
SELECT l.id::text, l.code, l.name, align.normalize_code('status', l.status)
  FROM legacy.md_supplier l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.14 md_customer 客户
CREATE TABLE IF NOT EXISTS align.md_customer (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_customer (legacy_id, code, name, status)
SELECT l.id::text, l.code, l.name, align.normalize_code('status', l.status)
  FROM legacy.md_customer l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.15 md_warehouse 仓库
CREATE TABLE IF NOT EXISTS align.md_warehouse (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_warehouse (legacy_id, code, name, status)
SELECT l.id::text, l.code, l.name, align.normalize_code('status', l.status)
  FROM legacy.md_warehouse l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.16 md_location 库位
CREATE TABLE IF NOT EXISTS align.md_location (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id    text UNIQUE NOT NULL,
    warehouse_id uuid REFERENCES align.md_warehouse(id),
    code         text NOT NULL,
    name         text NOT NULL,
    status       text NOT NULL DEFAULT 'active',
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_location (legacy_id, warehouse_id, code, name, status)
SELECT l.id::text,
       w.id,
       l.code,
       l.name,
       align.normalize_code('status', l.status)
  FROM legacy.md_location l
  LEFT JOIN align.md_warehouse w ON w.legacy_id = l.warehouse_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.17 md_bom BOM 头
CREATE TABLE IF NOT EXISTS align.md_bom (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id   text UNIQUE NOT NULL,
    material_id uuid REFERENCES align.md_material(id),
    version     text NOT NULL DEFAULT 'V1',
    status      text NOT NULL DEFAULT 'active',
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_bom (legacy_id, material_id, version, status)
SELECT l.id::text,
       m.id,
       COALESCE(l.version, 'V1'),
       align.normalize_code('status', l.status)
  FROM legacy.md_bom l
  LEFT JOIN align.md_material m ON m.legacy_id = l.material_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.18 md_bom_line BOM 行
CREATE TABLE IF NOT EXISTS align.md_bom_line (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id    text UNIQUE NOT NULL,
    bom_id       uuid REFERENCES align.md_bom(id),
    material_id  uuid REFERENCES align.md_material(id),
    qty          numeric(18,6) NOT NULL DEFAULT 0,
    created_at   timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_bom_line (legacy_id, bom_id, material_id, qty)
SELECT l.id::text, b.id, m.id, COALESCE(l.qty, 0)
  FROM legacy.md_bom_line l
  LEFT JOIN align.md_bom b      ON b.legacy_id = l.bom_id::text
  LEFT JOIN align.md_material m ON m.legacy_id = l.material_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.19 md_process 工序
CREATE TABLE IF NOT EXISTS align.md_process (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_process (legacy_id, code, name, status)
SELECT l.id::text, l.code, l.name, align.normalize_code('status', l.status)
  FROM legacy.md_process l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.20 md_routing 工艺路线
CREATE TABLE IF NOT EXISTS align.md_routing (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id   text UNIQUE NOT NULL,
    material_id uuid REFERENCES align.md_material(id),
    version     text NOT NULL DEFAULT 'V1',
    status      text NOT NULL DEFAULT 'active',
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_routing (legacy_id, material_id, version, status)
SELECT l.id::text,
       m.id,
       COALESCE(l.version, 'V1'),
       align.normalize_code('status', l.status)
  FROM legacy.md_routing l
  LEFT JOIN align.md_material m ON m.legacy_id = l.material_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.21 md_routing_step 工艺路线工序
CREATE TABLE IF NOT EXISTS align.md_routing_step (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    routing_id uuid REFERENCES align.md_routing(id),
    process_id uuid REFERENCES align.md_process(id),
    seq        integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_routing_step (legacy_id, routing_id, process_id, seq)
SELECT l.id::text, r.id, p.id, COALESCE(l.seq, 1)
  FROM legacy.md_routing_step l
  LEFT JOIN align.md_routing r ON r.legacy_id = l.routing_id::text
  LEFT JOIN align.md_process p ON p.legacy_id = l.process_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.22 md_work_center 工作中心
CREATE TABLE IF NOT EXISTS align.md_work_center (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_work_center (legacy_id, code, name, status)
SELECT l.id::text, l.code, l.name, align.normalize_code('status', l.status)
  FROM legacy.md_work_center l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.23 md_equipment 设备
CREATE TABLE IF NOT EXISTS align.md_equipment (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id      text UNIQUE NOT NULL,
    work_center_id uuid REFERENCES align.md_work_center(id),
    code           text NOT NULL,
    name           text NOT NULL,
    status         text NOT NULL DEFAULT 'active',
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_equipment (legacy_id, work_center_id, code, name, status)
SELECT l.id::text,
       wc.id,
       l.code,
       l.name,
       align.normalize_code('status', l.status)
  FROM legacy.md_equipment l
  LEFT JOIN align.md_work_center wc ON wc.legacy_id = l.work_center_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.24 md_shift 班次
CREATE TABLE IF NOT EXISTS align.md_shift (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    start_time time,
    end_time   time,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_shift (legacy_id, code, name, start_time, end_time, status)
SELECT l.id::text, l.code, l.name, l.start_time, l.end_time,
       align.normalize_code('status', l.status)
  FROM legacy.md_shift l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.25 md_calendar 日历
CREATE TABLE IF NOT EXISTS align.md_calendar (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    cal_date   date NOT NULL,
    is_workday boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_calendar (legacy_id, cal_date, is_workday)
SELECT l.id::text,
       l.cal_date,
       (align.normalize_code('yes_no', l.is_workday) = 'true')
  FROM legacy.md_calendar l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.26 md_currency 币种
CREATE TABLE IF NOT EXISTS align.md_currency (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_currency (legacy_id, code, name, status)
SELECT l.id::text, l.code, l.name, align.normalize_code('status', l.status)
  FROM legacy.md_currency l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.27 md_tax 税率
CREATE TABLE IF NOT EXISTS align.md_tax (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    rate       numeric(9,6) NOT NULL DEFAULT 0,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_tax (legacy_id, code, rate, status)
SELECT l.id::text, l.code, COALESCE(l.rate, 0), align.normalize_code('status', l.status)
  FROM legacy.md_tax l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.28 md_uom_conversion 单位换算
CREATE TABLE IF NOT EXISTS align.md_uom_conversion (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id   text UNIQUE NOT NULL,
    from_unit_id uuid REFERENCES align.md_unit(id),
    to_unit_id   uuid REFERENCES align.md_unit(id),
    factor      numeric(18,6) NOT NULL DEFAULT 1,
    created_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_uom_conversion (legacy_id, from_unit_id, to_unit_id, factor)
SELECT l.id::text, fu.id, tu.id, COALESCE(l.factor, 1)
  FROM legacy.md_uom_conversion l
  LEFT JOIN align.md_unit fu ON fu.legacy_id = l.from_unit_id::text
  LEFT JOIN align.md_unit tu ON tu.legacy_id = l.to_unit_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.29 md_partner 合作伙伴
CREATE TABLE IF NOT EXISTS align.md_partner (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    code       text NOT NULL,
    name       text NOT NULL,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_partner (legacy_id, code, name, status)
SELECT l.id::text, l.code, l.name, align.normalize_code('status', l.status)
  FROM legacy.md_partner l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.30 md_dict 数据字典
CREATE TABLE IF NOT EXISTS align.md_dict (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    domain     text NOT NULL,
    code       text NOT NULL,
    label      text NOT NULL,
    status     text NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_dict (legacy_id, domain, code, label, status)
SELECT l.id::text, l.domain, l.code, l.label, align.normalize_code('status', l.status)
  FROM legacy.md_dict l
ON CONFLICT (legacy_id) DO NOTHING;

-- 2.31 md_dict_item 数据字典项
CREATE TABLE IF NOT EXISTS align.md_dict_item (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_id  text UNIQUE NOT NULL,
    dict_id    uuid REFERENCES align.md_dict(id),
    code       text NOT NULL,
    label      text NOT NULL,
    sort_no    integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO align.md_dict_item (legacy_id, dict_id, code, label, sort_no)
SELECT l.id::text, d.id, l.code, l.label, COALESCE(l.sort_no, 0)
  FROM legacy.md_dict_item l
  LEFT JOIN align.md_dict d ON d.legacy_id = l.dict_id::text
ON CONFLICT (legacy_id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 3. 迁移审计落账
-- ---------------------------------------------------------------------------
INSERT INTO align.migration_log (table_name, legacy_id, new_id)
SELECT 'org_company', legacy_id, id FROM align.org_company
UNION ALL SELECT 'org_department', legacy_id, id FROM align.org_department
UNION ALL SELECT 'org_workshop', legacy_id, id FROM align.org_workshop
UNION ALL SELECT 'org_team', legacy_id, id FROM align.org_team
UNION ALL SELECT 'org_position', legacy_id, id FROM align.org_position
UNION ALL SELECT 'hr_employee', legacy_id, id FROM align.hr_employee
UNION ALL SELECT 'hr_user', legacy_id, id FROM align.hr_user
UNION ALL SELECT 'hr_role', legacy_id, id FROM align.hr_role
UNION ALL SELECT 'hr_user_role', legacy_id, id FROM align.hr_user_role
UNION ALL SELECT 'md_material', legacy_id, id FROM align.md_material
UNION ALL SELECT 'md_material_category', legacy_id, id FROM align.md_material_category
UNION ALL SELECT 'md_unit', legacy_id, id FROM align.md_unit
UNION ALL SELECT 'md_supplier', legacy_id, id FROM align.md_supplier
UNION ALL SELECT 'md_customer', legacy_id, id FROM align.md_customer
UNION ALL SELECT 'md_warehouse', legacy_id, id FROM align.md_warehouse
UNION ALL SELECT 'md_location', legacy_id, id FROM align.md_location
UNION ALL SELECT 'md_bom', legacy_id, id FROM align.md_bom
UNION ALL SELECT 'md_bom_line', legacy_id, id FROM align.md_bom_line
UNION ALL SELECT 'md_process', legacy_id, id FROM align.md_process
UNION ALL SELECT 'md_routing', legacy_id, id FROM align.md_routing
UNION ALL SELECT 'md_routing_step', legacy_id, id FROM align.md_routing_step
UNION ALL SELECT 'md_work_center', legacy_id, id FROM align.md_work_center
UNION ALL SELECT 'md_equipment', legacy_id, id FROM align.md_equipment
UNION ALL SELECT 'md_shift', legacy_id, id FROM align.md_shift
UNION ALL SELECT 'md_calendar', legacy_id, id FROM align.md_calendar
UNION ALL SELECT 'md_currency', legacy_id, id FROM align.md_currency
UNION ALL SELECT 'md_tax', legacy_id, id FROM align.md_tax
UNION ALL SELECT 'md_uom_conversion', legacy_id, id FROM align.md_uom_conversion
UNION ALL SELECT 'md_partner', legacy_id, id FROM align.md_partner
UNION ALL SELECT 'md_dict', legacy_id, id FROM align.md_dict
UNION ALL SELECT 'md_dict_item', legacy_id, id FROM align.md_dict_item;

COMMIT;
