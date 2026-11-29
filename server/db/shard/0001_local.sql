-- 0001_local.sql —— 每分片本地表（每个分片库执行，含首分片）
-- 来源：ws/cloud/db/shard/control.ddl.sql 的 per-shard 部分（T-G3-shard-control）
-- M3 定案改动：tenant_id TEXT → uuid
-- 作用：①分片自证身份（防连错库）②写栅栏（迁移期防双写）
-- 幂等：可重复执行

BEGIN;

-- ① 分片自证身份：起服时校验「我连的库是不是我以为的那个分片」
CREATE TABLE IF NOT EXISTS local_shard_identity (
    shard_id        TEXT PRIMARY KEY,
    shard_name      TEXT NOT NULL UNIQUE,
    bootstrapped_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ② 写栅栏：迁移期把 fence_state 置 fenced，写请求被拒，读放行
CREATE TABLE IF NOT EXISTS tenant_write_fence (
    tenant_id   uuid PRIMARY KEY,
    shard_id    TEXT NOT NULL,
    route_epoch BIGINT NOT NULL CHECK (route_epoch >= 1),
    fence_state TEXT NOT NULL DEFAULT 'active'
                CHECK (fence_state IN ('active', 'fenced', 'draining')),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tenant_write_fence_shard
    ON tenant_write_fence (shard_id);

COMMIT;
