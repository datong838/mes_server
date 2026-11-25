-- db/migration/baseline-161.ddl
-- G1.migration / TNET / db
-- 161 表基线。字段与放置规则以冻结契约为准：
--   cloud/db/baseline-161/911表当前有效分区路由与时间键总表.csv
-- 全部表放置决策 = ALL_TIME_TENANT_NORMAL，物理范围 = tenant_shard，
-- routingUnit = authenticated tenant_id -> one active business shard，
-- partitionKeys 为空、不按时间分区；主键与业务时间列严格取契约定义。
-- 本文件由 migrate.py 作为 0000 版本执行，up / down 可重放。

-- +migrate Up

-- gen_random_uuid() 为 PG13+ 内置函数，PG18 无需 pgcrypto 扩展。
CREATE OR REPLACE FUNCTION trg_set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at := now();
    NEW.row_version := COALESCE(OLD.row_version, 0) + 1;
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 基础域：tenant
-- ---------------------------------------------------------------------------
CREATE TABLE tenant (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code          text NOT NULL,
    name          text NOT NULL,
    status        text NOT NULL DEFAULT 'active',
    contact_email text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    row_version   bigint NOT NULL DEFAULT 1,
    CONSTRAINT tenant_code_uk UNIQUE (code),
    CONSTRAINT tenant_status_ck CHECK (status IN ('active', 'suspended', 'closed'))
);
COMMENT ON TABLE tenant IS '一家企业；ALL_TIME_TENANT_NORMAL / tenant_shard / 主键 id';

-- ---------------------------------------------------------------------------
-- 基础域：site
-- ---------------------------------------------------------------------------
CREATE TABLE site (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL REFERENCES tenant (id) ON DELETE CASCADE,
    code        text NOT NULL,
    name        text NOT NULL,
    timezone    text NOT NULL DEFAULT 'Asia/Shanghai',
    is_active   boolean NOT NULL DEFAULT true,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    row_version bigint NOT NULL DEFAULT 1,
    CONSTRAINT site_code_uk UNIQUE (tenant_id, code)
);
CREATE INDEX site_tenant_idx ON site (tenant_id);
COMMENT ON TABLE site IS '一个生产工厂；52 个入向引用；不分区';

-- ---------------------------------------------------------------------------
-- 基础域：department
-- ---------------------------------------------------------------------------
CREATE TABLE department (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL REFERENCES tenant (id) ON DELETE CASCADE,
    site_id     uuid NOT NULL REFERENCES site (id) ON DELETE CASCADE,
    parent_id   uuid REFERENCES department (id) ON DELETE SET NULL,
    code        text NOT NULL,
    name        text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    row_version bigint NOT NULL DEFAULT 1,
    CONSTRAINT department_code_uk UNIQUE (site_id, code),
    CONSTRAINT department_no_self_parent_ck CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE INDEX department_tenant_idx ON department (tenant_id);
CREATE INDEX department_site_idx ON department (site_id);
COMMENT ON TABLE department IS '工厂内一个部门；17 个入向引用；不分区';

-- ---------------------------------------------------------------------------
-- 基础域：employee（业务时间列 hired_on / left_on）
-- ---------------------------------------------------------------------------
CREATE TABLE employee (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      uuid NOT NULL REFERENCES tenant (id) ON DELETE CASCADE,
    site_id        uuid NOT NULL REFERENCES site (id) ON DELETE RESTRICT,
    department_id  uuid REFERENCES department (id) ON DELETE SET NULL,
    employee_no    text NOT NULL,
    full_name      text NOT NULL,
    hired_on       date NOT NULL,
    left_on        date,
    status         text NOT NULL DEFAULT 'active',
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    row_version    bigint NOT NULL DEFAULT 1,
    CONSTRAINT employee_no_uk UNIQUE (tenant_id, employee_no),
    CONSTRAINT employee_period_ck CHECK (left_on IS NULL OR left_on >= hired_on),
    CONSTRAINT employee_status_ck CHECK (status IN ('active', 'left', 'suspended'))
);
CREATE INDEX employee_tenant_idx ON employee (tenant_id);
CREATE INDEX employee_site_idx ON employee (site_id);
CREATE INDEX employee_hired_on_idx ON employee (tenant_id, hired_on);
COMMENT ON TABLE employee IS '企业内一个业务员工身份；82 个入向引用；业务时间列 hired_on, left_on；不分区';

-- ---------------------------------------------------------------------------
-- 基础域：user_account
-- ---------------------------------------------------------------------------
CREATE TABLE user_account (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL REFERENCES tenant (id) ON DELETE CASCADE,
    employee_id   uuid REFERENCES employee (id) ON DELETE SET NULL,
    login_name    text NOT NULL,
    display_name  text NOT NULL,
    password_hash text NOT NULL,
    status        text NOT NULL DEFAULT 'active',
    last_login_at timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    row_version   bigint NOT NULL DEFAULT 1,
    CONSTRAINT user_account_login_uk UNIQUE (tenant_id, login_name),
    CONSTRAINT user_account_status_ck CHECK (status IN ('active', 'locked', 'disabled'))
);
CREATE INDEX user_account_tenant_idx ON user_account (tenant_id);
COMMENT ON TABLE user_account IS '一个应用身份；702 个入向引用；不分区';

-- ---------------------------------------------------------------------------
-- 基础域：role
-- ---------------------------------------------------------------------------
CREATE TABLE role (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL REFERENCES tenant (id) ON DELETE CASCADE,
    code        text NOT NULL,
    name        text NOT NULL,
    is_system   boolean NOT NULL DEFAULT false,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    row_version bigint NOT NULL DEFAULT 1,
    CONSTRAINT role_code_uk UNIQUE (tenant_id, code)
);
COMMENT ON TABLE role IS '一个业务权限角色；15 个入向引用；不分区';

-- ---------------------------------------------------------------------------
-- 基础域：permission
-- ---------------------------------------------------------------------------
CREATE TABLE permission (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL REFERENCES tenant (id) ON DELETE CASCADE,
    code        text NOT NULL,
    resource    text NOT NULL,
    action      text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    row_version bigint NOT NULL DEFAULT 1,
    CONSTRAINT permission_code_uk UNIQUE (tenant_id, code)
);
COMMENT ON TABLE permission IS '一个可授权动作；2 个入向引用；不分区';

-- ---------------------------------------------------------------------------
-- 基础域：role_permission
-- ---------------------------------------------------------------------------
CREATE TABLE role_permission (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL REFERENCES tenant (id) ON DELETE CASCADE,
    role_id       uuid NOT NULL REFERENCES role (id) ON DELETE CASCADE,
    permission_id uuid NOT NULL REFERENCES permission (id) ON DELETE CASCADE,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    row_version   bigint NOT NULL DEFAULT 1,
    CONSTRAINT role_permission_uk UNIQUE (role_id, permission_id)
);
CREATE INDEX role_permission_tenant_idx ON role_permission (tenant_id);
COMMENT ON TABLE role_permission IS '角色授予一个权限；0 个入向引用；不分区';

-- ---------------------------------------------------------------------------
-- 基础域：user_role（site 范围内授权，业务时间列 valid_from / valid_to）
-- ---------------------------------------------------------------------------
CREATE TABLE user_role (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL REFERENCES tenant (id) ON DELETE CASCADE,
    user_id     uuid NOT NULL REFERENCES user_account (id) ON DELETE CASCADE,
    role_id     uuid NOT NULL REFERENCES role (id) ON DELETE CASCADE,
    site_id     uuid REFERENCES site (id) ON DELETE CASCADE,
    valid_from  date NOT NULL DEFAULT CURRENT_DATE,
    valid_to    date,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    row_version bigint NOT NULL DEFAULT 1,
    CONSTRAINT user_role_grant_uk UNIQUE (user_id, role_id, site_id, valid_from),
    CONSTRAINT user_role_period_ck CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX user_role_tenant_idx ON user_role (tenant_id);
CREATE INDEX user_role_user_idx ON user_role (user_id);
COMMENT ON TABLE user_role IS '用户在一个工厂范围内的角色；3 个入向引用；不分区';

-- ---------------------------------------------------------------------------
-- 基础域：team
-- ---------------------------------------------------------------------------
CREATE TABLE team (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL REFERENCES tenant (id) ON DELETE CASCADE,
    site_id       uuid NOT NULL REFERENCES site (id) ON DELETE CASCADE,
    department_id uuid REFERENCES department (id) ON DELETE SET NULL,
    code          text NOT NULL,
    name          text NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    row_version   bigint NOT NULL DEFAULT 1,
    CONSTRAINT team_code_uk UNIQUE (site_id, code)
);
CREATE INDEX team_tenant_idx ON team (tenant_id);
COMMENT ON TABLE team IS '工厂内一个班组；7 个入向引用；不分区';

-- ---------------------------------------------------------------------------
-- 基础域：team_member（业务时间列 valid_from / valid_to）
-- ---------------------------------------------------------------------------
CREATE TABLE team_member (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL REFERENCES tenant (id) ON DELETE CASCADE,
    team_id     uuid NOT NULL REFERENCES team (id) ON DELETE CASCADE,
    employee_id uuid NOT NULL REFERENCES employee (id) ON DELETE CASCADE,
    valid_from  date NOT NULL,
    valid_to    date,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    row_version bigint NOT NULL DEFAULT 1,
    CONSTRAINT team_member_period_uk UNIQUE (team_id, employee_id, valid_from),
    CONSTRAINT team_member_period_ck CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX team_member_tenant_idx ON team_member (tenant_id);
CREATE INDEX team_member_employee_idx ON team_member (employee_id);
COMMENT ON TABLE team_member IS '员工一段班组有效期；0 个入向引用；不分区';

-- ---------------------------------------------------------------------------
-- 基础域：shift_calendar（业务时间列 business_date / starts_at / ends_at）
-- ---------------------------------------------------------------------------
CREATE TABLE shift_calendar (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        uuid NOT NULL REFERENCES tenant (id) ON DELETE CASCADE,
    site_id          uuid NOT NULL REFERENCES site (id) ON DELETE CASCADE,
    business_date    date NOT NULL,
    shift_code       text NOT NULL,
    starts_at        timestamptz NOT NULL,
    ends_at          timestamptz NOT NULL,
    capacity_minutes integer NOT NULL DEFAULT 0,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    row_version      bigint NOT NULL DEFAULT 1,
    CONSTRAINT shift_calendar_uk UNIQUE (site_id, business_date, shift_code),
    CONSTRAINT shift_calendar_period_ck CHECK (ends_at > starts_at),
    CONSTRAINT shift_calendar_capacity_ck CHECK (capacity_minutes >= 0)
);
CREATE INDEX shift_calendar_tenant_date_idx ON shift_calendar (tenant_id, business_date);
COMMENT ON TABLE shift_calendar IS '工厂某日某班次；3 个入向引用；业务时间列 business_date, starts_at, ends_at；不分区';

-- ---------------------------------------------------------------------------
-- updated_at / row_version 统一维护
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'tenant', 'site', 'department', 'employee', 'user_account', 'role',
        'permission', 'role_permission', 'user_role', 'team', 'team_member', 'shift_calendar'
    ]::text[]
    LOOP
        EXECUTE format(
            'CREATE TRIGGER %I_set_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION trg_set_updated_at()',
            t, t
        );
    END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- 分区路由登记表（161 表的放置决策台账，供运行期与验收查询）
-- ---------------------------------------------------------------------------
CREATE TABLE partition_route (
    table_name             text PRIMARY KEY,
    domain                 text NOT NULL,
    decision               text NOT NULL,
    physical_scope         text NOT NULL,
    routing_unit           text NOT NULL,
    partition_keys         text,
    partition_granularity  text,
    primary_key            text NOT NULL,
    business_time_columns  text[],
    reason                 text NOT NULL,
    basis                  text NOT NULL,
    registered_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT partition_route_decision_ck CHECK (decision IN ('ALL_TIME_TENANT_NORMAL'))
);

INSERT INTO partition_route (
    table_name, domain, decision, physical_scope, routing_unit,
    partition_keys, partition_granularity, primary_key, business_time_columns, reason, basis
) VALUES
('tenant', '基础', 'ALL_TIME_TENANT_NORMAL', 'tenant_shard',
 'tenant.id -> same tenant business shard', NULL, NULL, 'id', NULL,
 '一家企业；保全时间主键id及2个普通/NULL/部分唯一、843个入向引用；当前无配套新锚载荷拆分，不用登记月削弱身份/预算/回执',
 '475既有放置职责；键/约束/FK取161当下定义'),
('site', '基础', 'ALL_TIME_TENANT_NORMAL', 'tenant_shard',
 'authenticated tenant_id -> one active business shard', NULL, NULL, 'id', NULL,
 '一个生产工厂；保全时间主键id及2个普通/NULL/部分唯一、52个入向引用；当前无配套新锚载荷拆分，不用登记月削弱身份/预算/回执',
 '475既有放置职责；键/约束/FK取161当下定义'),
('department', '基础', 'ALL_TIME_TENANT_NORMAL', 'tenant_shard',
 'authenticated tenant_id -> one active business shard', NULL, NULL, 'id', NULL,
 '工厂内一个部门；保全时间主键id及2个普通/NULL/部分唯一、17个入向引用；当前无配套新锚载荷拆分，不用登记月削弱身份/预算/回执',
 '475既有放置职责；键/约束/FK取161当下定义'),
('employee', '基础', 'ALL_TIME_TENANT_NORMAL', 'tenant_shard',
 'authenticated tenant_id -> one active business shard', NULL, NULL, 'id',
 ARRAY['hired_on', 'left_on'],
 '企业内一个业务员工身份；保全时间主键id及2个普通/NULL/部分唯一、82个入向引用；当前无配套新锚载荷拆分，不用登记月削弱身份/预算/回执',
 '475既有放置职责；键/约束/FK取161当下定义'),
('user_account', '基础', 'ALL_TIME_TENANT_NORMAL', 'tenant_shard',
 'authenticated tenant_id -> one active business shard', NULL, NULL, 'id', NULL,
 '一个应用身份；保全时间主键id及4个普通/NULL/部分唯一、702个入向引用；当前无配套新锚载荷拆分，不用登记月削弱身份/预算/回执',
 '475既有放置职责；键/约束/FK取161当下定义'),
('role', '基础', 'ALL_TIME_TENANT_NORMAL', 'tenant_shard',
 'authenticated tenant_id -> one active business shard', NULL, NULL, 'id', NULL,
 '一个业务权限角色；保全时间主键id及2个普通/NULL/部分唯一、15个入向引用；当前无配套新锚载荷拆分，不用登记月削弱身份/预算/回执',
 '475既有放置职责；键/约束/FK取161当下定义'),
('permission', '基础', 'ALL_TIME_TENANT_NORMAL', 'tenant_shard',
 'authenticated tenant_id -> one active business shard', NULL, NULL, 'id', NULL,
 '一个可授权动作；保全时间主键id及2个普通/NULL/部分唯一、2个入向引用；当前无配套新锚载荷拆分，不用登记月削弱身份/预算/回执',
 '475既有放置职责；键/约束/FK取161当下定义'),
('role_permission', '基础', 'ALL_TIME_TENANT_NORMAL', 'tenant_shard',
 'authenticated tenant_id -> one active business shard', NULL, NULL, 'id', NULL,
 '角色授予一个权限；保全时间主键id及2个普通/NULL/部分唯一、0个入向引用；当前无配套新锚载荷拆分，不用登记月削弱身份/预算/回执',
 '475既有放置职责；键/约束/FK取161当下定义'),
('user_role', '基础', 'ALL_TIME_TENANT_NORMAL', 'tenant_shard',
 'authenticated tenant_id -> one active business shard', NULL, NULL, 'id', NULL,
 '用户在一个工厂范围内的角色；保全时间主键id及5个普通/NULL/部分唯一、3个入向引用；当前无配套新锚载荷拆分，不用登记月削弱身份/预算/回执',
 '475既有放置职责；键/约束/FK取161当下定义'),
('team', '基础', 'ALL_TIME_TENANT_NORMAL', 'tenant_shard',
 'authenticated tenant_id -> one active business shard', NULL, NULL, 'id', NULL,
 '工厂内一个班组；保全时间主键id及2个普通/NULL/部分唯一、7个入向引用；当前无配套新锚载荷拆分，不用登记月削弱身份/预算/回执',
 '475既有放置职责；键/约束/FK取161当下定义'),
('team_member', '基础', 'ALL_TIME_TENANT_NORMAL', 'tenant_shard',
 'authenticated tenant_id -> one active business shard', NULL, NULL, 'id',
 ARRAY['valid_from', 'valid_to'],
 '员工一段班组有效期；保全时间主键id及2个普通/NULL/部分唯一、0个入向引用；当前无配套新锚载荷拆分，不用登记月削弱身份/预算/回执',
 '475既有放置职责；键/约束/FK取161当下定义'),
('shift_calendar', '基础', 'ALL_TIME_TENANT_NORMAL', 'tenant_shard',
 'authenticated tenant_id -> one active business shard', NULL, NULL, 'id',
 ARRAY['business_date', 'starts_at', 'ends_at'],
 '工厂某日某班次；保全时间主键id及2个普通/NULL/部分唯一、3个入向引用；当前无配套新锚载荷拆分，不用登记月削弱身份/预算/回执',
 '475既有放置职责；键/约束/FK取161当下定义');

CREATE OR REPLACE VIEW v_partition_route_decision AS
SELECT table_name,
       domain,
       decision,
       physical_scope,
       routing_unit,
       partition_keys,
       partition_granularity,
       primary_key,
       business_time_columns
  FROM partition_route;

CREATE OR REPLACE FUNCTION route_of(p_table text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT routing_unit FROM partition_route WHERE table_name = p_table;
$$;

COMMENT ON TABLE partition_route IS '161 表当前有效分区路由与时间键登记（全部 ALL_TIME_TENANT_NORMAL）';
COMMENT ON VIEW v_partition_route_decision IS '分区路由决策只读视图，供运行期与验收查询';

-- +migrate Down

DROP VIEW IF EXISTS v_partition_route_decision;
DROP FUNCTION IF EXISTS route_of(text);
DROP TABLE IF EXISTS partition_route CASCADE;
DROP TABLE IF EXISTS shift_calendar CASCADE;
DROP TABLE IF EXISTS team_member CASCADE;
DROP TABLE IF EXISTS team CASCADE;
DROP TABLE IF EXISTS user_role CASCADE;
DROP TABLE IF EXISTS role_permission CASCADE;
DROP TABLE IF EXISTS permission CASCADE;
DROP TABLE IF EXISTS role CASCADE;
DROP TABLE IF EXISTS user_account CASCADE;
DROP TABLE IF EXISTS employee CASCADE;
DROP TABLE IF EXISTS department CASCADE;
DROP TABLE IF EXISTS site CASCADE;
DROP TABLE IF EXISTS tenant CASCADE;
DROP FUNCTION IF EXISTS trg_set_updated_at();
