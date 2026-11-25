-- =============================================================================
-- T-G2-fullbuild · TNET · db 域 · 行级安全（RLS）
-- -----------------------------------------------------------------------------
-- 隔离模型：单库多租户，所有业务表带 tenant_id uuid，
--           RLS 谓词 tenant_id = tnet.current_tenant_id()。
-- 会话约定：
--   SET tnet.tenant_id = '<uuid>'   业务会话必须设置（缺失时策略 fail-closed：零行）
--   SET tnet.bypass_rls = 'on'      仅迁移/对账账号使用（默认 off）
-- 前置：full.ddl、partition.sql 已执行。
-- 幂等性：ENABLE RLS / CREATE OR REPLACE 可重复执行，策略使用 DROP IF EXISTS 后重建。
-- =============================================================================

SET client_min_messages = warning;
SET TIME ZONE 'UTC';

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. 会话上下文辅助函数
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tnet.current_tenant_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_raw text;
BEGIN
  v_raw := nullif(btrim(coalesce(current_setting('tnet.tenant_id', true), '')), '');
  IF v_raw IS NULL THEN
    RETURN NULL;  -- 未设置会话租户：策略按 NULL 比较 -> 零行（fail-closed）
  END IF;

  BEGIN
    RETURN v_raw::uuid;
  EXCEPTION
    WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'TNET_RLS_TENANT_INVALID: tnet.tenant_id=% 不是合法 uuid', v_raw
        USING ERRCODE = '22P02';
  END;
END;
$$;
COMMENT ON FUNCTION tnet.current_tenant_id() IS '读取会话租户；未设置返回 NULL（fail-closed），格式非法抛 22P02';

CREATE OR REPLACE FUNCTION tnet.require_tenant_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_tenant uuid;
BEGIN
  v_tenant := tnet.current_tenant_id();
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'TNET_RLS_TENANT_MISSING: 会话变量 tnet.tenant_id 未设置'
      USING ERRCODE = '42501';
  END IF;
  RETURN v_tenant;
END;
$$;
COMMENT ON FUNCTION tnet.require_tenant_id() IS '写入路径强校验：无租户上下文直接拒绝（42501）';

CREATE OR REPLACE FUNCTION tnet.rls_bypass()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT lower(coalesce(current_setting('tnet.bypass_rls', true), 'off'))
         IN ('on', 'true', '1', 'yes');
$$;
COMMENT ON FUNCTION tnet.rls_bypass() IS '迁移/对账账号旁路开关，仅当会话显式 SET tnet.bypass_rls = on 时为真';

CREATE OR REPLACE FUNCTION tnet.set_tenant(p_tenant_id uuid)
RETURNS uuid
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_tenant_id IS NULL THEN
    RAISE EXCEPTION 'TNET_RLS_TENANT_INVALID: p_tenant_id 不能为 NULL'
      USING ERRCODE = '22004';
  END IF;
  PERFORM set_config('tnet.tenant_id', p_tenant_id::text, false);
  RETURN p_tenant_id;
END;
$$;

CREATE OR REPLACE FUNCTION tnet.set_bypass(p_on boolean)
RETURNS boolean
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM set_config('tnet.bypass_rls', CASE WHEN coalesce(p_on, false) THEN 'on' ELSE 'off' END, false);
  RETURN coalesce(p_on, false);
END;
$$;

CREATE OR REPLACE FUNCTION tnet.clear_tenant()
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM set_config('tnet.tenant_id', '', false);
END;
$$;

-- -----------------------------------------------------------------------------
-- 2. 租户级业务表：启用 RLS + 租户隔离策略
--    （分区表只需在父表启用，策略自动作用于所有分区）
-- -----------------------------------------------------------------------------
ALTER TABLE tnet.tnet_node            ENABLE ROW LEVEL SECURITY;
ALTER TABLE tnet.tnet_link            ENABLE ROW LEVEL SECURITY;
ALTER TABLE tnet.tnet_event_log       ENABLE ROW LEVEL SECURITY;
ALTER TABLE tnet.tnet_capacity_sample ENABLE ROW LEVEL SECURITY;
ALTER TABLE tnet.tnet_outbox          ENABLE ROW LEVEL SECURITY;
ALTER TABLE tnet.tnet_idempotency     ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tnet_node_tenant_isolation ON tnet.tnet_node;
CREATE POLICY tnet_node_tenant_isolation ON tnet.tnet_node
  FOR ALL TO PUBLIC
  USING (tnet.rls_bypass() OR tenant_id = tnet.current_tenant_id())
  WITH CHECK (tnet.rls_bypass() OR tenant_id = tnet.current_tenant_id());

DROP POLICY IF EXISTS tnet_link_tenant_isolation ON tnet.tnet_link;
CREATE POLICY tnet_link_tenant_isolation ON tnet.tnet_link
  FOR ALL TO PUBLIC
  USING (tnet.rls_bypass() OR tenant_id = tnet.current_tenant_id())
  WITH CHECK (tnet.rls_bypass() OR tenant_id = tnet.current_tenant_id());

DROP POLICY IF EXISTS tnet_event_log_tenant_isolation ON tnet.tnet_event_log;
CREATE POLICY tnet_event_log_tenant_isolation ON tnet.tnet_event_log
  FOR ALL TO PUBLIC
  USING (tnet.rls_bypass() OR tenant_id = tnet.current_tenant_id())
  WITH CHECK (tnet.rls_bypass() OR tenant_id = tnet.current_tenant_id());

DROP POLICY IF EXISTS tnet_capacity_sample_tenant_isolation ON tnet.tnet_capacity_sample;
CREATE POLICY tnet_capacity_sample_tenant_isolation ON tnet.tnet_capacity_sample
  FOR ALL TO PUBLIC
  USING (tnet.rls_bypass() OR tenant_id = tnet.current_tenant_id())
  WITH CHECK (tnet.rls_bypass() OR tenant_id = tnet.current_tenant_id());

DROP POLICY IF EXISTS tnet_outbox_tenant_isolation ON tnet.tnet_outbox;
CREATE POLICY tnet_outbox_tenant_isolation ON tnet.tnet_outbox
  FOR ALL TO PUBLIC
  USING (tnet.rls_bypass() OR tenant_id = tnet.current_tenant_id())
  WITH CHECK (tnet.rls_bypass() OR tenant_id = tnet.current_tenant_id());

DROP POLICY IF EXISTS tnet_idempotency_tenant_isolation ON tnet.tnet_idempotency;
CREATE POLICY tnet_idempotency_tenant_isolation ON tnet.tnet_idempotency
  FOR ALL TO PUBLIC
  USING (tnet.rls_bypass() OR tenant_id = tnet.current_tenant_id())
  WITH CHECK (tnet.rls_bypass() OR tenant_id = tnet.current_tenant_id());

-- -----------------------------------------------------------------------------
-- 3. 全局参考表：读开放（契约索引需被所有租户读取），写仅旁路账号
-- -----------------------------------------------------------------------------
ALTER TABLE tnet.tnet_api_contract    ENABLE ROW LEVEL SECURITY;
ALTER TABLE tnet.tnet_schema_version  ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tnet_api_contract_read ON tnet.tnet_api_contract;
CREATE POLICY tnet_api_contract_read ON tnet.tnet_api_contract
  FOR SELECT TO PUBLIC
  USING (true);

DROP POLICY IF EXISTS tnet_api_contract_write ON tnet.tnet_api_contract;
CREATE POLICY tnet_api_contract_write ON tnet.tnet_api_contract
  FOR ALL TO PUBLIC
  USING (tnet.rls_bypass())
  WITH CHECK (tnet.rls_bypass());

DROP POLICY IF EXISTS tnet_schema_version_read ON tnet.tnet_schema_version;
CREATE POLICY tnet_schema_version_read ON tnet.tnet_schema_version
  FOR SELECT TO PUBLIC
  USING (true);

DROP POLICY IF EXISTS tnet_schema_version_write ON tnet.tnet_schema_version;
CREATE POLICY tnet_schema_version_write ON tnet.tnet_schema_version
  FOR ALL TO PUBLIC
  USING (tnet.rls_bypass())
  WITH CHECK (tnet.rls_bypass());

COMMIT;

-- -----------------------------------------------------------------------------
-- 使用示例（应用侧 handler 在事务开始时执行）：
--   SELECT tnet.set_tenant('11111111-1111-1111-1111-111111111111'::uuid);
--   -- 之后所有 tnet.* 读写自动按 tenant_id 过滤
-- -----------------------------------------------------------------------------
