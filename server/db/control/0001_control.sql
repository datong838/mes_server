-- 0001_control.sql —— 分片控制面（控制面库执行：mrpmes）
-- 来源：ws/cloud/db/shard/control.ddl.sql（T-G3-shard-control，已 done）
-- M3 定案改动：tenant_id TEXT → uuid（FIELD-CONTRACT 硬约束）；tenant_migration.status 7 态 → 11 态
-- 幂等：可重复执行

BEGIN;

CREATE SCHEMA IF NOT EXISTS shard_control;

-- 逻辑租户注册
CREATE TABLE IF NOT EXISTS shard_control.platform_tenant (
    tenant_id    uuid PRIMARY KEY,
    tenant_code  TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active', 'suspended', 'archived')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 物理分片注册
CREATE TABLE IF NOT EXISTS shard_control.database_shard (
    shard_id   TEXT PRIMARY KEY,
    shard_name TEXT NOT NULL UNIQUE,
    host       TEXT NOT NULL,
    port       INTEGER NOT NULL CHECK (port > 0 AND port <= 65535),
    db_name    TEXT NOT NULL,
    role       TEXT NOT NULL DEFAULT 'primary'
               CHECK (role IN ('primary', 'replica')),
    status     TEXT NOT NULL DEFAULT 'active'
               CHECK (status IN ('active', 'draining', 'offline')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 租户 → 分片路由（epoch + 写栅栏）
CREATE TABLE IF NOT EXISTS shard_control.tenant_route (
    tenant_id   uuid PRIMARY KEY
                REFERENCES shard_control.platform_tenant (tenant_id) ON DELETE CASCADE,
    shard_id    TEXT NOT NULL
                REFERENCES shard_control.database_shard (shard_id),
    route_epoch BIGINT NOT NULL DEFAULT 1 CHECK (route_epoch >= 1),
    fence_state TEXT NOT NULL DEFAULT 'active'
                CHECK (fence_state IN ('active', 'fenced', 'draining')),
    is_primary  BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tenant_route_shard
    ON shard_control.tenant_route (shard_id);

-- 每租户只能有一条 primary 路由
CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_route_primary
    ON shard_control.tenant_route (tenant_id)
    WHERE is_primary;

-- 跨片迁移（状态机按 11 态，见 migration-check.sql）
CREATE TABLE IF NOT EXISTS shard_control.tenant_migration (
    migration_id    TEXT PRIMARY KEY,
    tenant_id       uuid NOT NULL
                    REFERENCES shard_control.platform_tenant (tenant_id) ON DELETE CASCADE,
    source_shard_id TEXT NOT NULL
                    REFERENCES shard_control.database_shard (shard_id),
    target_shard_id TEXT NOT NULL
                    REFERENCES shard_control.database_shard (shard_id),
    source_epoch    BIGINT NOT NULL CHECK (source_epoch >= 1),
    target_epoch    BIGINT NOT NULL CHECK (target_epoch >= 1),
    status          TEXT NOT NULL DEFAULT 'planned'
                    CHECK (status IN (
                        'planned', 'copying', 'catching_up', 'quiescing', 'verified',
                        'cutover', 'observing', 'completed',
                        'failed', 'rollback_pending', 'rolled_back'
                    )),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (source_shard_id <> target_shard_id),
    CHECK (target_epoch > source_epoch)
);

CREATE INDEX IF NOT EXISTS idx_tenant_migration_tenant
    ON shard_control.tenant_migration (tenant_id, status);

-- 迁移分步审计
CREATE TABLE IF NOT EXISTS shard_control.migration_step_evidence (
    evidence_id  BIGSERIAL PRIMARY KEY,
    migration_id TEXT NOT NULL
                 REFERENCES shard_control.tenant_migration (migration_id) ON DELETE CASCADE,
    step_name    TEXT NOT NULL,
    step_seq     INTEGER NOT NULL CHECK (step_seq >= 0),
    status       TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'failed', 'skipped')),
    detail       JSONB NOT NULL DEFAULT '{}'::jsonb,
    recorded_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (migration_id, step_name, step_seq)
);

CREATE INDEX IF NOT EXISTS idx_migration_step_evidence_migration
    ON shard_control.migration_step_evidence (migration_id, step_seq);

COMMIT;
