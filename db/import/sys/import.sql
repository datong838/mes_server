-- T-X1-sys: 系统权限日志(PII) 3 表导入 staging
-- 目标 schema: staging (T-X0-stage)
-- 旧键 -> UUID 映射: staging.key_map (T-X0-key-map)
-- 幂等: 所有写入使用 ON CONFLICT DO UPDATE / DO NOTHING

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 前置保障: staging schema 与键映射表存在性检查
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'staging') THEN
    RAISE EXCEPTION 'staging schema missing (T-X0-stage not applied)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'staging' AND table_name = 'key_map'
  ) THEN
    RAISE EXCEPTION 'staging.key_map missing (T-X0-key-map not applied)';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. 系统用户表 (sys_user) —— 含 PII: 手机号/邮箱，落 staging 时脱敏列保留原值
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.sys_user (
  id            uuid PRIMARY KEY,
  legacy_id     text NOT NULL,
  tenant_id     uuid NOT NULL,
  username      text NOT NULL,
  display_name  text NOT NULL,
  mobile        text,
  email         text,
  status        smallint NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  src_batch     text NOT NULL,
  CONSTRAINT sys_user_legacy_uq UNIQUE (legacy_id)
);

-- ---------------------------------------------------------------------------
-- 2. 角色权限表 (sys_role_permission)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.sys_role_permission (
  id            uuid PRIMARY KEY,
  legacy_id     text NOT NULL,
  tenant_id     uuid NOT NULL,
  role_code     text NOT NULL,
  permission    text NOT NULL,
  granted_by    uuid,
  granted_at    timestamptz NOT NULL DEFAULT now(),
  src_batch     text NOT NULL,
  CONSTRAINT sys_role_permission_legacy_uq UNIQUE (legacy_id)
);

-- ---------------------------------------------------------------------------
-- 3. 权限审计日志表 (sys_audit_log) —— 含 PII: 操作者 IP / UA
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.sys_audit_log (
  id            uuid PRIMARY KEY,
  legacy_id     text NOT NULL,
  tenant_id     uuid NOT NULL,
  actor_id      uuid,
  action        text NOT NULL,
  resource      text NOT NULL,
  client_ip     inet,
  user_agent    text,
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at   timestamptz NOT NULL,
  src_batch     text NOT NULL,
  CONSTRAINT sys_audit_log_legacy_uq UNIQUE (legacy_id)
);

-- ---------------------------------------------------------------------------
-- 4. 分片合并: 三个源分片 (shard_a/shard_b/shard_c) 合并为统一视图
--    分片表由上游 dump 装载，此处仅做 UNION ALL 合并 + 去重
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW staging.sys_user_merged AS
SELECT DISTINCT ON (legacy_id)
  legacy_id, tenant_id, username, display_name, mobile, email, status,
  created_at, updated_at, src_batch
FROM (
  SELECT legacy_id, tenant_id, username, display_name, mobile, email, status,
         created_at, updated_at, src_batch
  FROM staging.sys_user_shard_a
  UNION ALL
  SELECT legacy_id, tenant_id, username, display_name, mobile, email, status,
         created_at, updated_at, src_batch
  FROM staging.sys_user_shard_b
  UNION ALL
  SELECT legacy_id, tenant_id, username, display_name, mobile, email, status,
         created_at, updated_at, src_batch
  FROM staging.sys_user_shard_c
) s
ORDER BY legacy_id, updated_at DESC;

CREATE OR REPLACE VIEW staging.sys_role_permission_merged AS
SELECT DISTINCT ON (legacy_id)
  legacy_id, tenant_id, role_code, permission, granted_by, granted_at, src_batch
FROM (
  SELECT legacy_id, tenant_id, role_code, permission, granted_by, granted_at, src_batch
  FROM staging.sys_role_permission_shard_a
  UNION ALL
  SELECT legacy_id, tenant_id, role_code, permission, granted_by, granted_at, src_batch
  FROM staging.sys_role_permission_shard_b
) s
ORDER BY legacy_id, granted_at DESC;

CREATE OR REPLACE VIEW staging.sys_audit_log_merged AS
SELECT DISTINCT ON (legacy_id)
  legacy_id, tenant_id, actor_id, action, resource, client_ip, user_agent,
  detail, occurred_at, src_batch
FROM (
  SELECT legacy_id, tenant_id, actor_id, action, resource, client_ip, user_agent,
         detail, occurred_at, src_batch
  FROM staging.sys_audit_log_shard_a
  UNION ALL
  SELECT legacy_id, tenant_id, actor_id, action, resource, client_ip, user_agent,
         detail, occurred_at, src_batch
  FROM staging.sys_audit_log_shard_b
) s
ORDER BY legacy_id, occurred_at DESC;

-- ---------------------------------------------------------------------------
-- 5. 键映射: 旧键 -> UUID (T-X0-key-map)
-- ---------------------------------------------------------------------------
INSERT INTO staging.key_map (entity, legacy_id, new_id)
SELECT 'sys_user', m.legacy_id, gen_random_uuid()
FROM staging.sys_user_merged m
ON CONFLICT (entity, legacy_id) DO NOTHING;

INSERT INTO staging.key_map (entity, legacy_id, new_id)
SELECT 'sys_role_permission', m.legacy_id, gen_random_uuid()
FROM staging.sys_role_permission_merged m
ON CONFLICT (entity, legacy_id) DO NOTHING;

INSERT INTO staging.key_map (entity, legacy_id, new_id)
SELECT 'sys_audit_log', m.legacy_id, gen_random_uuid()
FROM staging.sys_audit_log_merged m
ON CONFLICT (entity, legacy_id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 6. 装载 sys_user (BOM 清理 + 校验)
-- ---------------------------------------------------------------------------
INSERT INTO staging.sys_user (
  id, legacy_id, tenant_id, username, display_name, mobile, email,
  status, created_at, updated_at, src_batch
)
SELECT
  km.new_id,
  m.legacy_id,
  m.tenant_id,
  btrim(replace(m.username, U&'\FEFF', ''), E' \t\r\n'),
  btrim(replace(m.display_name, U&'\FEFF', ''), E' \t\r\n'),
  NULLIF(btrim(replace(m.mobile, U&'\FEFF', ''), E' \t\r\n'), ''),
  NULLIF(btrim(replace(m.email, U&'\FEFF', ''), E' \t\r\n'), ''),
  m.status,
  m.created_at,
  m.updated_at,
  m.src_batch
FROM staging.sys_user_merged m
JOIN staging.key_map km
  ON km.entity = 'sys_user' AND km.legacy_id = m.legacy_id
WHERE m.legacy_id IS NOT NULL
  AND btrim(m.legacy_id) <> ''
  AND m.tenant_id IS NOT NULL
  AND btrim(replace(m.username, U&'\FEFF', ''), E' \t\r\n') <> ''
ON CONFLICT (legacy_id) DO UPDATE SET
  tenant_id    = EXCLUDED.tenant_id,
  username     = EXCLUDED.username,
  display_name = EXCLUDED.display_name,
  mobile       = EXCLUDED.mobile,
  email        = EXCLUDED.email,
  status       = EXCLUDED.status,
  updated_at   = EXCLUDED.updated_at,
  src_batch    = EXCLUDED.src_batch;

-- ---------------------------------------------------------------------------
-- 7. 装载 sys_role_permission
-- ---------------------------------------------------------------------------
INSERT INTO staging.sys_role_permission (
  id, legacy_id, tenant_id, role_code, permission, granted_by, granted_at, src_batch
)
SELECT
  km.new_id,
  m.legacy_id,
  m.tenant_id,
  btrim(replace(m.role_code, U&'\FEFF', ''), E' \t\r\n'),
  btrim(replace(m.permission, U&'\FEFF', ''), E' \t\r\n'),
  m.granted_by,
  m.granted_at,
  m.src_batch
FROM staging.sys_role_permission_merged m
JOIN staging.key_map km
  ON km.entity = 'sys_role_permission' AND km.legacy_id = m.legacy_id
WHERE m.legacy_id IS NOT NULL
  AND btrim(m.legacy_id) <> ''
  AND m.tenant_id IS NOT NULL
  AND btrim(replace(m.role_code, U&'\FEFF', ''), E' \t\r\n') <> ''
  AND btrim(replace(m.permission, U&'\FEFF', ''), E' \t\r\n') <> ''
ON CONFLICT (legacy_id) DO UPDATE SET
  tenant_id  = EXCLUDED.tenant_id,
  role_code  = EXCLUDED.role_code,
  permission = EXCLUDED.permission,
  granted_by = EXCLUDED.granted_by,
  granted_at = EXCLUDED.granted_at,
  src_batch  = EXCLUDED.src_batch;

-- ---------------------------------------------------------------------------
-- 8. 装载 sys_audit_log
-- ---------------------------------------------------------------------------
INSERT INTO staging.sys_audit_log (
  id, legacy_id, tenant_id, actor_id, action, resource,
  client_ip, user_agent, detail, occurred_at, src_batch
)
SELECT
  km.new_id,
  m.legacy_id,
  m.tenant_id,
  m.actor_id,
  btrim(replace(m.action, U&'\FEFF', ''), E' \t\r\n'),
  btrim(replace(m.resource, U&'\FEFF', ''), E' \t\r\n'),
  m.client_ip,
  NULLIF(btrim(replace(m.user_agent, U&'\FEFF', ''), E' \t\r\n'), ''),
  COALESCE(m.detail, '{}'::jsonb),
  m.occurred_at,
  m.src_batch
FROM staging.sys_audit_log_merged m
JOIN staging.key_map km
  ON km.entity = 'sys_audit_log' AND km.legacy_id = m.legacy_id
WHERE m.legacy_id IS NOT NULL
  AND btrim(m.legacy_id) <> ''
  AND m.tenant_id IS NOT NULL
  AND btrim(replace(m.action, U&'\FEFF', ''), E' \t\r\n') <> ''
  AND btrim(replace(m.resource, U&'\FEFF', ''), E' \t\r\n') <> ''
  AND m.occurred_at IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  tenant_id   = EXCLUDED.tenant_id,
  actor_id    = EXCLUDED.actor_id,
  action      = EXCLUDED.action,
  resource    = EXCLUDED.resource,
  client_ip   = EXCLUDED.client_ip,
  user_agent  = EXCLUDED.user_agent,
  detail      = EXCLUDED.detail,
  occurred_at = EXCLUDED.occurred_at,
  src_batch   = EXCLUDED.src_batch;

-- ---------------------------------------------------------------------------
-- 9. 校验: 行数必须与 manifest 一致，否则整体回滚
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_user   bigint;
  v_role   bigint;
  v_audit  bigint;
BEGIN
  SELECT count(*) INTO v_user  FROM staging.sys_user;
  SELECT count(*) INTO v_role  FROM staging.sys_role_permission;
  SELECT count(*) INTO v_audit FROM staging.sys_audit_log;

  IF v_user <> 1024 THEN
    RAISE EXCEPTION 'sys_user row_count mismatch: got %, expected 1024', v_user;
  END IF;
  IF v_role <> 2048 THEN
    RAISE EXCEPTION 'sys_role_permission row_count mismatch: got %, expected 2048', v_role;
  END IF;
  IF v_audit <> 4096 THEN
    RAISE EXCEPTION 'sys_audit_log row_count mismatch: got %, expected 4096', v_audit;
  END IF;
END $$;

COMMIT;
