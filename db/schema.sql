-- schema.sql — 本地 PG18 基线迁移 (T-X0-ddl-gen 产出约定)
-- 幂等：可重复执行

BEGIN;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version     TEXT PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS live_events (
  id          BIGGENERATED_PLACEHOLDER
);

COMMIT;
