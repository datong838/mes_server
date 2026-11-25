-- ============================================================================
-- 0001_init.sql —— MES 数据库基线 161 起步子集（up 迁移）
--
-- 权威输入：cloud/db/baseline-161/FROZEN.md（design_version=161-integrated516）
-- 起步子集 15 表（v0.3 的 14 表经 161 对齐后展开）：
--   v0.3 idempotency_key  ->  command_receipt + command_receipt_fact
--   v0.3 partner          ->  business_partner
--   其余同名直取：tenant / site / uom / outbox_event / item / warehouse /
--                location / department / employee / legal_entity /
--                audit_event / file_transfer
--
-- 约定：
--   * 主键统一 uuid（PG18 内置 gen_random_uuid()，无需 pgcrypto）
--   * 业务表统一 created_at/updated_at/created_by/updated_by/version（乐观锁）
--   * 多租户隔离：tenant_id NOT NULL，含 tenant 列的复合外键保证跨租户引用不可能
--   * 可重复执行（IF NOT EXISTS / DROP TRIGGER IF EXISTS）
-- ============================================================================

BEGIN;

CREATE SCHEMA IF NOT EXISTS mes;

COMMENT ON SCHEMA mes IS 'MES 业务 schema，基线 161 起步子集（15 表）';

-- ----------------------------------------------------------------------------
-- 通用触发器函数：维护 updated_at 并递增乐观锁 version
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION mes.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  NEW.updated_at := now();
  NEW.version := COALESCE(OLD.version, 1) + 1;
  RETURN NEW;
END;
$fn$;

COMMENT ON FUNCTION mes.set_updated_at() IS '统一维护 updated_at 与乐观锁 version';

-- ----------------------------------------------------------------------------
-- 1. tenant 租户
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.tenant (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code        text        NOT NULL,
  name        text        NOT NULL,
  status      text        NOT NULL DEFAULT 'active',
  timezone    text        NOT NULL DEFAULT 'Asia/Shanghai',
  locale      text        NOT NULL DEFAULT 'zh-CN',
  metadata    jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  updated_by  uuid,
  version     integer     NOT NULL DEFAULT 1,
  CONSTRAINT tenant_code_uk    UNIQUE (code),
  CONSTRAINT tenant_code_ck    CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$'),
  CONSTRAINT tenant_name_ck    CHECK (length(btrim(name)) > 0),
  CONSTRAINT tenant_status_ck  CHECK (status IN ('active', 'suspended', 'archived')),
  CONSTRAINT tenant_version_ck CHECK (version > 0)
);

COMMENT ON TABLE mes.tenant IS '租户；全库多租户根';

-- ----------------------------------------------------------------------------
-- 2. site 工厂/场所
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.site (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid        NOT NULL,
  code        text        NOT NULL,
  name        text        NOT NULL,
  site_type   text        NOT NULL DEFAULT 'plant',
  timezone    text        NOT NULL DEFAULT 'Asia/Shanghai',
  address     jsonb       NOT NULL DEFAULT '{}'::jsonb,
  is_active   boolean     NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  updated_by  uuid,
  version     integer     NOT NULL DEFAULT 1,
  CONSTRAINT site_id_tenant_uk   UNIQUE (id, tenant_id),
  CONSTRAINT site_tenant_code_uk UNIQUE (tenant_id, code),
  CONSTRAINT site_tenant_fk      FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT site_type_ck        CHECK (site_type IN ('plant', 'warehouse', 'office', 'supplier_site')),
  CONSTRAINT site_code_ck        CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$'),
  CONSTRAINT site_version_ck     CHECK (version > 0)
);

COMMENT ON TABLE mes.site IS '场所/工厂，站点级时间与时区基准';

-- ----------------------------------------------------------------------------
-- 3. uom 计量单位
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.uom (
  id           uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid          NOT NULL,
  code         text          NOT NULL,
  name         text          NOT NULL,
  category     text          NOT NULL DEFAULT 'quantity',
  base_uom_id  uuid,
  ratio        numeric(24,10) NOT NULL DEFAULT 1,
  is_base      boolean       NOT NULL DEFAULT false,
  created_at   timestamptz   NOT NULL DEFAULT now(),
  updated_at   timestamptz   NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  version      integer       NOT NULL DEFAULT 1,
  CONSTRAINT uom_id_tenant_uk   UNIQUE (id, tenant_id),
  CONSTRAINT uom_tenant_code_uk UNIQUE (tenant_id, code),
  CONSTRAINT uom_tenant_fk      FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT uom_base_fk        FOREIGN KEY (base_uom_id, tenant_id) REFERENCES mes.uom (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT uom_category_ck    CHECK (category IN ('quantity', 'weight', 'volume', 'length', 'area', 'time', 'package')),
  CONSTRAINT uom_ratio_ck       CHECK (ratio > 0),
  CONSTRAINT uom_self_ck        CHECK (base_uom_id IS NULL OR base_uom_id <> id),
  CONSTRAINT uom_version_ck     CHECK (version > 0)
);

COMMENT ON TABLE mes.uom IS '计量单位；ratio 相对于 base_uom_id 的换算系数';

-- ----------------------------------------------------------------------------
-- 4. legal_entity 法人主体
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.legal_entity (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid        NOT NULL,
  code          text        NOT NULL,
  name          text        NOT NULL,
  country_code  char(2)     NOT NULL DEFAULT 'CN',
  tax_id        text,
  currency_code char(3)     NOT NULL DEFAULT 'CNY',
  status        text        NOT NULL DEFAULT 'active',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  version       integer     NOT NULL DEFAULT 1,
  CONSTRAINT legal_entity_tenant_code_uk UNIQUE (tenant_id, code),
  CONSTRAINT legal_entity_tenant_fk      FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT legal_entity_country_ck     CHECK (country_code ~ '^[A-Z]{2}$'),
  CONSTRAINT legal_entity_currency_ck    CHECK (currency_code ~ '^[A-Z]{3}$'),
  CONSTRAINT legal_entity_status_ck      CHECK (status IN ('active', 'inactive', 'archived')),
  CONSTRAINT legal_entity_version_ck     CHECK (version > 0)
);

COMMENT ON TABLE mes.legal_entity IS '法人主体；161 中对应 legal_entity 同名表';

-- ----------------------------------------------------------------------------
-- 5. business_partner 业务伙伴（161 取代 v0.3 partner，含客户/供应商/承运商）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.business_partner (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid        NOT NULL,
  code          text        NOT NULL,
  name          text        NOT NULL,
  partner_type  text        NOT NULL DEFAULT 'customer',
  country_code  char(2)     NOT NULL DEFAULT 'CN',
  tax_id        text,
  email         text,
  phone         text,
  status        text        NOT NULL DEFAULT 'active',
  attributes    jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  version       integer     NOT NULL DEFAULT 1,
  CONSTRAINT business_partner_tenant_code_uk UNIQUE (tenant_id, code),
  CONSTRAINT business_partner_tenant_fk      FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT business_partner_type_ck        CHECK (partner_type IN ('customer', 'supplier', 'carrier', 'both', 'other')),
  CONSTRAINT business_partner_status_ck      CHECK (status IN ('active', 'inactive', 'blocked')),
  CONSTRAINT business_partner_country_ck     CHECK (country_code ~ '^[A-Z]{2}$'),
  CONSTRAINT business_partner_email_ck       CHECK (email IS NULL OR email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  CONSTRAINT business_partner_version_ck     CHECK (version > 0)
);

COMMENT ON TABLE mes.business_partner IS '业务伙伴主数据（161 business_partner，族内另有 partner_contact/partner_relation）';

-- ----------------------------------------------------------------------------
-- 6. warehouse 仓库
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.warehouse (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid        NOT NULL,
  site_id         uuid        NOT NULL,
  code            text        NOT NULL,
  name            text        NOT NULL,
  warehouse_type  text        NOT NULL DEFAULT 'raw',
  is_active       boolean     NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  version         integer     NOT NULL DEFAULT 1,
  CONSTRAINT warehouse_id_tenant_uk   UNIQUE (id, tenant_id),
  CONSTRAINT warehouse_tenant_code_uk UNIQUE (tenant_id, code),
  CONSTRAINT warehouse_tenant_fk      FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT warehouse_site_fk        FOREIGN KEY (site_id, tenant_id) REFERENCES mes.site (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT warehouse_type_ck        CHECK (warehouse_type IN ('raw', 'wip', 'fg', 'quarantine', 'returns', 'consignment')),
  CONSTRAINT warehouse_version_ck     CHECK (version > 0)
);

COMMENT ON TABLE mes.warehouse IS '仓库；复合外键保证 site 与 warehouse 同租户';

-- ----------------------------------------------------------------------------
-- 7. location 库位
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.location (
  id            uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid          NOT NULL,
  warehouse_id  uuid          NOT NULL,
  code          text          NOT NULL,
  name          text          NOT NULL,
  location_type text          NOT NULL DEFAULT 'bin',
  capacity      numeric(18,6),
  is_active     boolean       NOT NULL DEFAULT true,
  created_at    timestamptz   NOT NULL DEFAULT now(),
  updated_at    timestamptz   NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  version       integer       NOT NULL DEFAULT 1,
  CONSTRAINT location_id_tenant_uk  UNIQUE (id, tenant_id),
  CONSTRAINT location_wh_code_uk    UNIQUE (warehouse_id, code),
  CONSTRAINT location_tenant_fk     FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT location_warehouse_fk  FOREIGN KEY (warehouse_id, tenant_id) REFERENCES mes.warehouse (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT location_type_ck       CHECK (location_type IN ('bin', 'dock', 'staging', 'line_side', 'virtual')),
  CONSTRAINT location_capacity_ck   CHECK (capacity IS NULL OR capacity >= 0),
  CONSTRAINT location_version_ck    CHECK (version > 0)
);

COMMENT ON TABLE mes.location IS '库位；仓库内唯一编码';

-- ----------------------------------------------------------------------------
-- 8. department 部门
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.department (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid        NOT NULL,
  site_id     uuid,
  parent_id   uuid,
  code        text        NOT NULL,
  name        text        NOT NULL,
  is_active   boolean     NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  updated_by  uuid,
  version     integer     NOT NULL DEFAULT 1,
  CONSTRAINT department_id_tenant_uk   UNIQUE (id, tenant_id),
  CONSTRAINT department_tenant_code_uk UNIQUE (tenant_id, code),
  CONSTRAINT department_tenant_fk      FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT department_site_fk        FOREIGN KEY (site_id, tenant_id) REFERENCES mes.site (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT department_parent_fk      FOREIGN KEY (parent_id, tenant_id) REFERENCES mes.department (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT department_self_ck        CHECK (parent_id IS NULL OR parent_id <> id),
  CONSTRAINT department_version_ck     CHECK (version > 0)
);

COMMENT ON TABLE mes.department IS '部门树；parent_id 自引用，层级深度由应用校验';

-- ----------------------------------------------------------------------------
-- 9. employee 员工
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.employee (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid        NOT NULL,
  department_id    uuid,
  code             text        NOT NULL,
  name             text        NOT NULL,
  email            text,
  position_title   text,
  hired_on         date,
  status           text        NOT NULL DEFAULT 'active',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  version          integer     NOT NULL DEFAULT 1,
  CONSTRAINT employee_id_tenant_uk   UNIQUE (id, tenant_id),
  CONSTRAINT employee_tenant_code_uk UNIQUE (tenant_id, code),
  CONSTRAINT employee_tenant_fk      FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT employee_dept_fk        FOREIGN KEY (department_id, tenant_id) REFERENCES mes.department (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT employee_status_ck      CHECK (status IN ('active', 'on_leave', 'resigned')),
  CONSTRAINT employee_email_ck       CHECK (email IS NULL OR email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  CONSTRAINT employee_version_ck     CHECK (version > 0)
);

COMMENT ON TABLE mes.employee IS '员工主数据；邮件在租户内大小写不敏感唯一';

-- ----------------------------------------------------------------------------
-- 10. item 物料
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.item (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid        NOT NULL,
  code             text        NOT NULL,
  name             text        NOT NULL,
  item_type        text        NOT NULL DEFAULT 'raw',
  base_uom_id      uuid,
  shelf_life_days  integer,
  lot_controlled   boolean     NOT NULL DEFAULT true,
  serial_controlled boolean    NOT NULL DEFAULT false,
  spec             jsonb       NOT NULL DEFAULT '{}'::jsonb,
  status           text        NOT NULL DEFAULT 'active',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  version          integer     NOT NULL DEFAULT 1,
  CONSTRAINT item_tenant_code_uk UNIQUE (tenant_id, code),
  CONSTRAINT item_tenant_fk      FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT item_uom_fk         FOREIGN KEY (base_uom_id, tenant_id) REFERENCES mes.uom (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT item_type_ck        CHECK (item_type IN ('raw', 'semi', 'fg', 'packaging', 'service', 'consumable')),
  CONSTRAINT item_status_ck      CHECK (status IN ('active', 'inactive', 'obsolete')),
  CONSTRAINT item_shelf_life_ck  CHECK (shelf_life_days IS NULL OR shelf_life_days >= 0),
  CONSTRAINT item_version_ck     CHECK (version > 0)
);

COMMENT ON TABLE mes.item IS '物料主数据；base_uom 与 item 必须同租户';

-- ----------------------------------------------------------------------------
-- 11. file_transfer 文件传输任务
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.file_transfer (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid        NOT NULL,
  direction        text        NOT NULL,
  bucket           text        NOT NULL DEFAULT 'mes-files',
  object_key       text        NOT NULL,
  content_type     text,
  byte_size        bigint      NOT NULL DEFAULT 0,
  checksum_sha256  text,
  status           text        NOT NULL DEFAULT 'pending',
  attempts         integer     NOT NULL DEFAULT 0,
  last_error       text,
  expires_at       timestamptz,
  completed_at     timestamptz,
  requested_by     uuid,
  metadata         jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  version          integer     NOT NULL DEFAULT 1,
  CONSTRAINT file_transfer_object_uk UNIQUE (tenant_id, bucket, object_key),
  CONSTRAINT file_transfer_tenant_fk FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT file_transfer_direction_ck CHECK (direction IN ('upload', 'download')),
  CONSTRAINT file_transfer_status_ck    CHECK (status IN ('pending', 'in_progress', 'completed', 'failed', 'expired', 'cancelled')),
  CONSTRAINT file_transfer_size_ck      CHECK (byte_size >= 0),
  CONSTRAINT file_transfer_attempts_ck  CHECK (attempts >= 0),
  CONSTRAINT file_transfer_sha_ck       CHECK (checksum_sha256 IS NULL OR checksum_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT file_transfer_key_ck       CHECK (length(btrim(object_key)) > 0),
  CONSTRAINT file_transfer_version_ck   CHECK (version > 0)
);

COMMENT ON TABLE mes.file_transfer IS '文件上传/下载任务；bucket+object_key 租户内唯一，天然幂等';

-- ----------------------------------------------------------------------------
-- 12. command_receipt 命令回执（161 取代 v0.3 idempotency_key）
--     幂等键： (tenant_id, command_type, idempotency_key)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.command_receipt (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid        NOT NULL,
  command_type     text        NOT NULL,
  idempotency_key  text        NOT NULL,
  request_hash     text        NOT NULL,
  status           text        NOT NULL DEFAULT 'received',
  attempts         integer     NOT NULL DEFAULT 0,
  response         jsonb,
  error_code       text,
  error_message    text,
  received_at      timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,
  expires_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  version          integer     NOT NULL DEFAULT 1,
  CONSTRAINT command_receipt_id_tenant_uk UNIQUE (id, tenant_id),
  CONSTRAINT command_receipt_idem_uk      UNIQUE (tenant_id, command_type, idempotency_key),
  CONSTRAINT command_receipt_tenant_fk    FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT command_receipt_status_ck    CHECK (status IN ('received', 'processing', 'succeeded', 'failed')),
  CONSTRAINT command_receipt_key_ck       CHECK (length(btrim(idempotency_key)) BETWEEN 1 AND 255),
  CONSTRAINT command_receipt_type_ck      CHECK (length(btrim(command_type)) > 0),
  CONSTRAINT command_receipt_hash_ck      CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT command_receipt_attempts_ck  CHECK (attempts >= 0),
  CONSTRAINT command_receipt_done_ck      CHECK (status NOT IN ('succeeded', 'failed') OR completed_at IS NOT NULL),
  CONSTRAINT command_receipt_version_ck   CHECK (version > 0)
);

COMMENT ON TABLE mes.command_receipt IS '命令回执/幂等表：同一 (tenant, command_type, idempotency_key) 只允许一条';
COMMENT ON COLUMN mes.command_receipt.request_hash IS '请求体 sha256（小写 hex），用于识别同键不同载荷的冲突提交';

-- ----------------------------------------------------------------------------
-- 13. command_receipt_fact 命令回执事实（一次命令产生的实体变更清单）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.command_receipt_fact (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid        NOT NULL,
  receipt_id   uuid        NOT NULL,
  seq          integer     NOT NULL,
  fact_type    text        NOT NULL,
  entity_type  text        NOT NULL,
  entity_id    uuid,
  payload      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT command_receipt_fact_seq_uk  UNIQUE (receipt_id, seq),
  CONSTRAINT command_receipt_fact_rec_fk  FOREIGN KEY (receipt_id, tenant_id) REFERENCES mes.command_receipt (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT command_receipt_fact_seq_ck  CHECK (seq > 0),
  CONSTRAINT command_receipt_fact_type_ck CHECK (length(btrim(fact_type)) > 0 AND length(btrim(entity_type)) > 0)
);

COMMENT ON TABLE mes.command_receipt_fact IS '命令回执事实行；随回执级联删除，seq 表示命令内顺序';

-- ----------------------------------------------------------------------------
-- 14. outbox_event 事务性发件箱
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.outbox_event (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid        NOT NULL,
  aggregate_type text        NOT NULL,
  aggregate_id   text        NOT NULL,
  event_type     text        NOT NULL,
  dedupe_key     text,
  payload        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  headers        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  status         text        NOT NULL DEFAULT 'pending',
  attempts       integer     NOT NULL DEFAULT 0,
  available_at   timestamptz NOT NULL DEFAULT now(),
  locked_at      timestamptz,
  locked_by      text,
  published_at   timestamptz,
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  updated_by     uuid,
  version        integer     NOT NULL DEFAULT 1,
  CONSTRAINT outbox_event_id_tenant_uk UNIQUE (id, tenant_id),
  CONSTRAINT outbox_event_tenant_fk    FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT outbox_event_status_ck    CHECK (status IN ('pending', 'inflight', 'published', 'failed', 'dead')),
  CONSTRAINT outbox_event_attempts_ck  CHECK (attempts >= 0),
  CONSTRAINT outbox_event_agg_ck       CHECK (length(btrim(aggregate_type)) > 0 AND length(btrim(aggregate_id)) > 0),
  CONSTRAINT outbox_event_type_ck      CHECK (length(btrim(event_type)) > 0),
  CONSTRAINT outbox_event_locked_ck    CHECK (status <> 'inflight' OR (locked_at IS NOT NULL AND locked_by IS NOT NULL)),
  CONSTRAINT outbox_event_version_ck   CHECK (version > 0)
);

COMMENT ON TABLE mes.outbox_event IS '发件箱：与业务写入同事务落库，后台投递后置 published';

-- ----------------------------------------------------------------------------
-- 15. audit_event 审计事件（append-only，租户内哈希链）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.audit_event (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  tenant_id    uuid        NOT NULL,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  actor_type   text        NOT NULL DEFAULT 'user',
  actor_id     uuid,
  action       text        NOT NULL,
  entity_type  text        NOT NULL,
  entity_id    uuid,
  request_id   text,
  trace_id     text,
  payload      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  prev_hash    text,
  hash         text        NOT NULL,
  CONSTRAINT audit_event_seq_uk   UNIQUE (seq),
  CONSTRAINT audit_event_tenant_fk FOREIGN KEY (tenant_id) REFERENCES mes.tenant (id) ON DELETE RESTRICT,
  CONSTRAINT audit_event_actor_ck CHECK (actor_type IN ('user', 'service', 'system')),
  CONSTRAINT audit_event_action_ck CHECK (length(btrim(action)) > 0 AND length(btrim(entity_type)) > 0),
  CONSTRAINT audit_event_prev_ck  CHECK (prev_hash IS NULL OR prev_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT audit_event_hash_ck  CHECK (hash ~ '^[0-9a-f]{64}$')
);

COMMENT ON TABLE mes.audit_event IS '审计事件（append-only）：hash = sha256(prev_hash || 规范化 payload)';
COMMENT ON COLUMN mes.audit_event.seq IS '全局自增序号，提供稳定回放顺序';

-- ----------------------------------------------------------------------------
-- 索引
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS item_type_active_idx
  ON mes.item (tenant_id, item_type) WHERE status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS employee_tenant_email_uk
  ON mes.employee (tenant_id, lower(email)) WHERE email IS NOT NULL;

CREATE INDEX IF NOT EXISTS employee_department_idx
  ON mes.employee (tenant_id, department_id);

CREATE INDEX IF NOT EXISTS business_partner_type_idx
  ON mes.business_partner (tenant_id, partner_type);

CREATE INDEX IF NOT EXISTS file_transfer_status_idx
  ON mes.file_transfer (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS command_receipt_status_idx
  ON mes.command_receipt (tenant_id, status, received_at DESC);

CREATE INDEX IF NOT EXISTS command_receipt_expires_idx
  ON mes.command_receipt (expires_at) WHERE expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS command_receipt_fact_entity_idx
  ON mes.command_receipt_fact (tenant_id, entity_type, entity_id);

CREATE INDEX IF NOT EXISTS outbox_event_dispatch_idx
  ON mes.outbox_event (available_at) WHERE status IN ('pending', 'failed');

CREATE UNIQUE INDEX IF NOT EXISTS outbox_event_dedupe_uk
  ON mes.outbox_event (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS audit_event_tenant_time_idx
  ON mes.audit_event (tenant_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS audit_event_entity_idx
  ON mes.audit_event (tenant_id, entity_type, entity_id, occurred_at DESC);

-- ----------------------------------------------------------------------------
-- updated_at / version 触发器（业务可变表）
-- ----------------------------------------------------------------------------
DO $do$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'tenant', 'site', 'uom', 'legal_entity', 'business_partner',
    'warehouse', 'location', 'department', 'employee', 'item',
    'file_transfer', 'command_receipt', 'outbox_event'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON mes.%I', 'trg_' || t || '_updated_at', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON mes.%I FOR EACH ROW EXECUTE FUNCTION mes.set_updated_at()',
      'trg_' || t || '_updated_at', t
    );
  END LOOP;
END;
$do$;

-- ----------------------------------------------------------------------------
-- 审计表 append-only 保护（禁止 UPDATE/DELETE）
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION mes.audit_event_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  RAISE EXCEPTION 'audit_event is append-only, % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$fn$;

DROP TRIGGER IF EXISTS trg_audit_event_append_only ON mes.audit_event;
CREATE TRIGGER trg_audit_event_append_only
  BEFORE UPDATE OR DELETE ON mes.audit_event
  FOR EACH ROW EXECUTE FUNCTION mes.audit_event_append_only();

-- ----------------------------------------------------------------------------
-- 迁移记账
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mes.schema_migration (
  version     text        PRIMARY KEY,
  description text        NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now(),
  applied_by  text        NOT NULL DEFAULT current_user
);

COMMENT ON TABLE mes.schema_migration IS '已应用迁移版本台账';

INSERT INTO mes.schema_migration (version, description)
VALUES ('0001_init', '基线 161 起步子集 15 表（含 command_receipt/business_partner/outbox_event）')
ON CONFLICT (version) DO NOTHING;

COMMIT;
