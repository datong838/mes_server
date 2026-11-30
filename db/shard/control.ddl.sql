-- T-G3-shard-control: control-plane DDL for sharding
-- Target: PostgreSQL 18
-- Idempotent: safe to run on an empty database.

BEGIN;

CREATE SCHEMA IF NOT EXISTS shard_control;

-- ---------------------------------------------------------------------------
-- platform_tenant: logical tenant registry (control plane)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shard_control.platform_tenant (
    tenant_id        TEXT PRIMARY KEY,
    tenant_code      TEXT NOT NULL UNIQUE,
    tenant_name      TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'suspended', 'archived')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- database_shard: physical shard registry
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shard_control.database_shard (
    shard_id         TEXT PRIMARY KEY,
    shard_name       TEXT NOT NULL UNIQUE,
    host             TEXT NOT NULL,
    port             INTEGER NOT NULL CHECK (port > 0 AND port < 65536),
    database_name    TEXT NOT NULL,
    role             TEXT NOT NULL DEFAULT 'primary'
                     CHECK (role IN ('primary', 'replica')),
    status           TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'draining', 'offline')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- tenant_route: tenant -> shard routing with epoch versioning
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shard_control.tenant_route (
    tenant_id        TEXT PRIMARY KEY
                     REFERENCES shard_control.platform_tenant (tenant_id) ON DELETE CASCADE,
    shard_id         TEXT NOT NULL
                     REFERENCES shard_control.database_shard (shard_id),
    route_epoch      BIGINT NOT NULL DEFAULT 1 CHECK (route_epoch >= 1),
    route_status     TEXT NOT NULL DEFAULT 'active'
                     CHECK (route_status IN ('active', 'migrating', 'retired')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tenant_route_shard
    ON shard_control.tenant_route (shard_id);

-- ---------------------------------------------------------------------------
-- tenant_migration: tenant relocation between shards
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shard_control.tenant_migration (
    migration_id     TEXT PRIMARY KEY,
    tenant_id        TEXT NOT NULL
                     REFERENCES shard_control.platform_tenant (tenant_id) ON DELETE CASCADE,
    source_shard_id  TEXT NOT NULL
                     REFERENCES shard_control.database_shard (shard_id),
    target_shard_id  TEXT NOT NULL
                     REFERENCES shard_control.database_shard (shard_id),
    source_epoch     BIGINT NOT NULL CHECK (source_epoch >= 1),
    target_epoch     BIGINT NOT NULL CHECK (target_epoch >= 1),
    status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'copying', 'verifying', 'cutover', 'done', 'failed')),
    started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at      TIMESTAMPTZ,
    CHECK (source_shard_id <> target_shard_id),
    CHECK (target_epoch > source_epoch)
);

CREATE INDEX IF NOT EXISTS idx_tenant_migration_tenant
    ON shard_control.tenant_migration (tenant_id, status);

-- ---------------------------------------------------------------------------
-- migration_step_evidence: per-step audit evidence for a migration
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shard_control.migration_step_evidence (
    evidence_id      TEXT PRIMARY KEY,
    migration_id     TEXT NOT NULL
                     REFERENCES shard_control.tenant_migration (migration_id) ON DELETE CASCADE,
    step_name        TEXT NOT NULL,
    step_status      TEXT NOT NULL DEFAULT 'ok'
                     CHECK (step_status IN ('ok', 'failed', 'skipped')),
    detail           JSONB NOT NULL DEFAULT '{}'::jsonb,
    recorded_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (migration_id, step_name)
);

CREATE INDEX IF NOT EXISTS idx_migration_step_evidence_migration
    ON shard_control.migration_step_evidence (migration_id);

-- ---------------------------------------------------------------------------
-- Per-shard local tables. These live in the shard's own database; the DDL is
-- emitted here so a fresh shard database can be bootstrapped from this file.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.local_shard_identity (
    shard_id         TEXT PRIMARY KEY,
    shard_name       TEXT NOT NULL UNIQUE,
    bootstrapped_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.tenant_write_fence (
    tenant_id        TEXT PRIMARY KEY,
    shard_id         TEXT NOT NULL,
    route_epoch      BIGINT NOT NULL CHECK (route_epoch >= 1),
    fence_state      TEXT NOT NULL DEFAULT 'active'
                     CHECK (fence_state IN ('active', 'frozen', 'retired')),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tenant_write_fence_state
    ON public.tenant_write_fence (fence_state);

COMMIT;
