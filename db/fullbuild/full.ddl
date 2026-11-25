-- =============================================================================
-- T-G2-fullbuild · 模块 TNET · 域 db · 全量 DDL（baseline 161）
-- -----------------------------------------------------------------------------
-- 上游依赖
--   * T-G1-migration : migrate.py --baseline 161 全量重建；verify_counts.sql 负责对账
--   * T-S2-contracts : cloud/contracts/schemas/INDEX.json（api_id -> schema 文件路径）
--                      + schemas.sha256 指纹；契约已冻结，本卡只读引用、不做修改
-- 执行顺序
--   full.ddl -> partition.sql -> rls.sql -> verify_all.sql
-- 幂等性
--   全部对象使用 IF NOT EXISTS / CREATE OR REPLACE / ON CONFLICT 表达，
--   同一个库中重复执行不会报错、不会产生重复对象（migrate.py 可安全重跑）。
-- UUID
--   统一使用 PostgreSQL 13+ 内置 gen_random_uuid()，不依赖 pgcrypto 扩展。
-- =============================================================================

SET client_min_messages = warning;
SET TIME ZONE 'UTC';

BEGIN;

-- -----------------------------------------------------------------------------
-- 0. Schema 与通用对象
-- -----------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS tnet;
COMMENT ON SCHEMA tnet IS 'TNET 模块数据域（domain=db, baseline=161）';

CREATE OR REPLACE FUNCTION tnet.touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION tnet.touch_updated_at() IS '维护 updated_at 列，供 BEFORE UPDATE 触发器调用';

-- -----------------------------------------------------------------------------
-- 1. tnet_node：网络节点主数据（POP / IXP / DC / EDGE / GW）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tnet.tnet_node (
  id            uuid        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id     uuid        NOT NULL,
  code          text        NOT NULL,
  name          text        NOT NULL,
  kind          text        NOT NULL DEFAULT 'POP',
  status        text        NOT NULL DEFAULT 'active',
  region        text        NOT NULL DEFAULT 'default',
  capacity_mbps bigint      NOT NULL DEFAULT 0,
  attrs         jsonb       NOT NULL DEFAULT '{}'::jsonb,
  version       integer     NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz,
  CONSTRAINT tnet_node_pkey PRIMARY KEY (id),
  CONSTRAINT tnet_node_code_chk CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$'),
  CONSTRAINT tnet_node_name_chk CHECK (length(btrim(name)) BETWEEN 1 AND 128),
  CONSTRAINT tnet_node_kind_chk CHECK (kind IN ('POP','IXP','DC','EDGE','GW')),
  CONSTRAINT tnet_node_status_chk CHECK (status IN ('active','maintenance','retired')),
  CONSTRAINT tnet_node_capacity_chk CHECK (capacity_mbps >= 0),
  CONSTRAINT tnet_node_version_chk CHECK (version > 0),
  CONSTRAINT tnet_node_attrs_chk CHECK (jsonb_typeof(attrs) = 'object')
);
COMMENT ON TABLE tnet.tnet_node IS 'TNET 网络节点主数据（按 tenant_id 逻辑隔离，软删用 deleted_at）';
COMMENT ON COLUMN tnet.tnet_node.version IS '乐观锁版本号，每次更新 +1';

-- -----------------------------------------------------------------------------
-- 2. tnet_link：节点间链路
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tnet.tnet_link (
  id             uuid        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id      uuid        NOT NULL,
  code           text        NOT NULL,
  src_node_id    uuid        NOT NULL,
  dst_node_id    uuid        NOT NULL,
  bandwidth_mbps bigint      NOT NULL DEFAULT 0,
  status         text        NOT NULL DEFAULT 'up',
  cost           numeric(12,4) NOT NULL DEFAULT 0,
  attrs          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  version        integer     NOT NULL DEFAULT 1,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  deleted_at     timestamptz,
  CONSTRAINT tnet_link_pkey PRIMARY KEY (id),
  CONSTRAINT tnet_link_code_chk CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$'),
  CONSTRAINT tnet_link_status_chk CHECK (status IN ('up','down','degraded','planned')),
  CONSTRAINT tnet_link_bandwidth_chk CHECK (bandwidth_mbps >= 0),
  CONSTRAINT tnet_link_cost_chk CHECK (cost >= 0),
  CONSTRAINT tnet_link_version_chk CHECK (version > 0),
  CONSTRAINT tnet_link_self_chk CHECK (src_node_id <> dst_node_id),
  CONSTRAINT tnet_link_attrs_chk CHECK (jsonb_typeof(attrs) = 'object'),
  CONSTRAINT tnet_link_src_fk FOREIGN KEY (src_node_id) REFERENCES tnet.tnet_node (id) ON DELETE RESTRICT,
  CONSTRAINT tnet_link_dst_fk FOREIGN KEY (dst_node_id) REFERENCES tnet.tnet_node (id) ON DELETE RESTRICT
);
COMMENT ON TABLE tnet.tnet_link IS 'TNET 节点间链路（有向边，软删用 deleted_at）';

-- -----------------------------------------------------------------------------
-- 3. tnet_event_log：领域事件流水（按月 RANGE 分区，子分区见 partition.sql）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tnet.tnet_event_log (
  event_id       uuid        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id      uuid        NOT NULL,
  event_type     text        NOT NULL,
  aggregate_type text        NOT NULL,
  aggregate_id   uuid        NOT NULL,
  payload        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  trace_id       text,
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tnet_event_log_pkey PRIMARY KEY (event_id, occurred_at),
  CONSTRAINT tnet_event_log_type_chk CHECK (length(btrim(event_type)) BETWEEN 1 AND 128),
  CONSTRAINT tnet_event_log_payload_chk CHECK (jsonb_typeof(payload) = 'object')
) PARTITION BY RANGE (occurred_at);
COMMENT ON TABLE tnet.tnet_event_log IS 'TNET 领域事件流水，按 occurred_at 月分区；分区键必须包含在主键中';

-- -----------------------------------------------------------------------------
-- 4. tnet_capacity_sample：容量采样时序（按月 RANGE 分区）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tnet.tnet_capacity_sample (
  sample_id    uuid        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id    uuid        NOT NULL,
  node_id      uuid        NOT NULL,
  link_id      uuid,
  sampled_at   timestamptz NOT NULL,
  ingress_mbps bigint      NOT NULL DEFAULT 0,
  egress_mbps  bigint      NOT NULL DEFAULT 0,
  util_ratio   numeric(6,4) NOT NULL DEFAULT 0,
  CONSTRAINT tnet_capacity_sample_pkey PRIMARY KEY (sample_id, sampled_at),
  CONSTRAINT tnet_capacity_ingress_chk CHECK (ingress_mbps >= 0),
  CONSTRAINT tnet_capacity_egress_chk CHECK (egress_mbps >= 0),
  CONSTRAINT tnet_capacity_util_chk CHECK (util_ratio >= 0 AND util_ratio <= 1.5)
) PARTITION BY RANGE (sampled_at);
COMMENT ON TABLE tnet.tnet_capacity_sample IS 'TNET 容量采样时序，按 sampled_at 月分区；分区表不建跨表外键（写入吞吐优先）';

-- -----------------------------------------------------------------------------
-- 5. tnet_outbox：事务性发件箱（事件契约投递）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tnet.tnet_outbox (
  id             uuid        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id      uuid        NOT NULL,
  event_id       uuid        NOT NULL DEFAULT gen_random_uuid(),
  event_type     text        NOT NULL,
  aggregate_type text        NOT NULL,
  aggregate_id   uuid        NOT NULL,
  payload        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  headers        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  status         text        NOT NULL DEFAULT 'pending',
  attempts       integer     NOT NULL DEFAULT 0,
  available_at   timestamptz NOT NULL DEFAULT now(),
  dispatched_at  timestamptz,
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tnet_outbox_pkey PRIMARY KEY (id),
  CONSTRAINT tnet_outbox_event_uq UNIQUE (event_id),
  CONSTRAINT tnet_outbox_status_chk CHECK (status IN ('pending','dispatched','failed','dead')),
  CONSTRAINT tnet_outbox_attempts_chk CHECK (attempts >= 0),
  CONSTRAINT tnet_outbox_payload_chk CHECK (jsonb_typeof(payload) = 'object'),
  CONSTRAINT tnet_outbox_headers_chk CHECK (jsonb_typeof(headers) = 'object')
);
COMMENT ON TABLE tnet.tnet_outbox IS 'TNET 事务性发件箱：与业务写同事务落库，由 dispatcher 异步投递';

-- -----------------------------------------------------------------------------
-- 6. tnet_idempotency：重复提交幂等表（写接口必用）
--    (tenant_id, api_id, idem_key) 唯一；request_hash 为 sha256 十六进制
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tnet.tnet_idempotency (
  id            uuid        NOT NULL DEFAULT gen_random_uuid(),
  tenant_id     uuid        NOT NULL,
  api_id        text        NOT NULL,
  idem_key      text        NOT NULL,
  request_hash  text        NOT NULL,
  status        text        NOT NULL DEFAULT 'in_progress',
  response_code integer,
  response_body jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  CONSTRAINT tnet_idempotency_pkey PRIMARY KEY (id),
  CONSTRAINT tnet_idempotency_uq UNIQUE (tenant_id, api_id, idem_key),
  CONSTRAINT tnet_idempotency_api_chk CHECK (length(btrim(api_id)) BETWEEN 1 AND 128),
  CONSTRAINT tnet_idempotency_key_chk CHECK (length(idem_key) BETWEEN 8 AND 128),
  CONSTRAINT tnet_idempotency_hash_chk CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT tnet_idempotency_status_chk CHECK (status IN ('in_progress','succeeded','failed')),
  CONSTRAINT tnet_idempotency_body_chk CHECK (response_body IS NULL OR jsonb_typeof(response_body) = 'object')
);
COMMENT ON TABLE tnet.tnet_idempotency IS '写接口幂等记录：同 key 重复提交返回首次结果，而非重复落库';

-- -----------------------------------------------------------------------------
-- 7. tnet_api_contract：T-S2 契约索引镜像（api_id -> schema 路径 + 指纹）
--    由契约同步任务写入，DDL 只负责结构；契约冻结、本卡不改内容
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tnet.tnet_api_contract (
  api_id        text        NOT NULL,
  module        text        NOT NULL,
  http_method   text        NOT NULL,
  path          text        NOT NULL,
  schema_path   text        NOT NULL,
  schema_sha256 text        NOT NULL,
  frozen        boolean     NOT NULL DEFAULT true,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tnet_api_contract_pkey PRIMARY KEY (api_id),
  CONSTRAINT tnet_api_contract_method_chk CHECK (http_method IN ('GET','POST','PUT','PATCH','DELETE')),
  CONSTRAINT tnet_api_contract_sha_chk CHECK (schema_sha256 ~ '^[0-9a-f]{64}$')
);
COMMENT ON TABLE tnet.tnet_api_contract IS 'T-S2-contracts 契约索引镜像（INDEX.json + schemas.sha256），只读引用';

-- -----------------------------------------------------------------------------
-- 8. tnet_schema_version：迁移版本账本（与 verify_counts.sql 对账）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tnet.tnet_schema_version (
  version    integer     NOT NULL,
  baseline   integer     NOT NULL,
  module     text        NOT NULL DEFAULT 'TNET',
  checksum   text        NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  note       text,
  CONSTRAINT tnet_schema_version_pkey PRIMARY KEY (version),
  CONSTRAINT tnet_schema_version_baseline_chk CHECK (baseline >= 1),
  CONSTRAINT tnet_schema_version_checksum_chk CHECK (length(btrim(checksum)) BETWEEN 1 AND 128)
);
COMMENT ON TABLE tnet.tnet_schema_version IS 'TNET 迁移版本账本，baseline=161 表示全量 DDL 已落库';

INSERT INTO tnet.tnet_schema_version (version, baseline, module, checksum, note)
VALUES (161, 161, 'TNET', 'baseline-161-fullbuild', 'T-G2-fullbuild 全量 DDL')
ON CONFLICT (version) DO UPDATE
  SET baseline   = EXCLUDED.baseline,
      module     = EXCLUDED.module,
      checksum   = EXCLUDED.checksum,
      note       = EXCLUDED.note;

-- -----------------------------------------------------------------------------
-- 9. 索引
-- -----------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS tnet_node_tenant_code_uq
  ON tnet.tnet_node (tenant_id, code) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS tnet_node_tenant_status_idx
  ON tnet.tnet_node (tenant_id, status) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS tnet_node_region_idx
  ON tnet.tnet_node (tenant_id, region) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS tnet_node_attrs_gin
  ON tnet.tnet_node USING gin (attrs jsonb_path_ops);

CREATE UNIQUE INDEX IF NOT EXISTS tnet_link_tenant_code_uq
  ON tnet.tnet_link (tenant_id, code) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS tnet_link_src_idx
  ON tnet.tnet_link (tenant_id, src_node_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS tnet_link_dst_idx
  ON tnet.tnet_link (tenant_id, dst_node_id) WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS tnet_event_log_tenant_time_idx
  ON tnet.tnet_event_log (tenant_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS tnet_event_log_aggregate_idx
  ON tnet.tnet_event_log (tenant_id, aggregate_type, aggregate_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS tnet_capacity_sample_node_idx
  ON tnet.tnet_capacity_sample (tenant_id, node_id, sampled_at DESC);
CREATE INDEX IF NOT EXISTS tnet_capacity_sample_link_idx
  ON tnet.tnet_capacity_sample (tenant_id, link_id, sampled_at DESC)
  WHERE link_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS tnet_outbox_dispatch_idx
  ON tnet.tnet_outbox (status, available_at)
  WHERE status IN ('pending','failed');
CREATE INDEX IF NOT EXISTS tnet_outbox_aggregate_idx
  ON tnet.tnet_outbox (tenant_id, aggregate_type, aggregate_id);

CREATE INDEX IF NOT EXISTS tnet_idempotency_expires_idx
  ON tnet.tnet_idempotency (expires_at);

CREATE INDEX IF NOT EXISTS tnet_api_contract_module_idx
  ON tnet.tnet_api_contract (module, http_method);

-- -----------------------------------------------------------------------------
-- 10. updated_at 触发器（幂等：已存在则跳过）
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_tbl text;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY['tnet_node','tnet_link','tnet_outbox','tnet_idempotency'] LOOP
    IF NOT EXISTS (
      SELECT 1
        FROM pg_trigger tg
       WHERE tg.tgrelid = format('tnet.%I', v_tbl)::regclass
         AND tg.tgname = v_tbl || '_touch_updated_at'
         AND NOT tg.tgisinternal
    ) THEN
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE UPDATE ON tnet.%I FOR EACH ROW EXECUTE FUNCTION tnet.touch_updated_at()',
        v_tbl || '_touch_updated_at', v_tbl);
    END IF;
  END LOOP;
END;
$$;

COMMIT;

-- -----------------------------------------------------------------------------
-- 下一步：执行 partition.sql（分区与默认分区）、rls.sql（租户隔离）、
--         最后执行 verify_all.sql 做全量自检。
-- -----------------------------------------------------------------------------
