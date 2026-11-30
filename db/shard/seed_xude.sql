-- T-G3-shard-control: seed data for 旭德铝制品 (Xude Aluminum) single-tenant single-shard
-- Idempotent: uses ON CONFLICT so re-running converges to the same state.

BEGIN;

-- Shard registry: shard-01 is the primary shard hosting Xude.
INSERT INTO shard_control.database_shard
    (shard_id, shard_name, host, port, database_name, role, status)
VALUES
    ('shard-01', 'shard-01', '127.0.0.1', 5432, 'mes_shard_01', 'primary', 'active')
ON CONFLICT (shard_id) DO UPDATE
    SET shard_name    = EXCLUDED.shard_name,
        host          = EXCLUDED.host,
        port          = EXCLUDED.port,
        database_name = EXCLUDED.database_name,
        role          = EXCLUDED.role,
        status        = EXCLUDED.status,
        updated_at    = now();

-- Tenant registry: 旭德铝制品.
INSERT INTO shard_control.platform_tenant
    (tenant_id, tenant_code, tenant_name, status)
VALUES
    ('tenant-xude', 'xude', '旭德铝制品', 'active')
ON CONFLICT (tenant_id) DO UPDATE
    SET tenant_code = EXCLUDED.tenant_code,
        tenant_name = EXCLUDED.tenant_name,
        status      = EXCLUDED.status,
        updated_at  = now();

-- Routing: Xude -> shard-01, epoch 1, active.
INSERT INTO shard_control.tenant_route
    (tenant_id, shard_id, route_epoch, route_status)
VALUES
    ('tenant-xude', 'shard-01', 1, 'active')
ON CONFLICT (tenant_id) DO UPDATE
    SET shard_id     = EXCLUDED.shard_id,
        route_epoch  = EXCLUDED.route_epoch,
        route_status = EXCLUDED.route_status,
        updated_at   = now();

-- Per-shard identity + write fence for shard-01.
INSERT INTO public.local_shard_identity (shard_id, shard_name)
VALUES ('shard-01', 'shard-01')
ON CONFLICT (shard_id) DO UPDATE
    SET shard_name = EXCLUDED.shard_name;

INSERT INTO public.tenant_write_fence
    (tenant_id, shard_id, route_epoch, fence_state)
VALUES
    ('tenant-xude', 'shard-01', 1, 'active')
ON CONFLICT (tenant_id) DO UPDATE
    SET shard_id    = EXCLUDED.shard_id,
        route_epoch = EXCLUDED.route_epoch,
        fence_state = EXCLUDED.fence_state,
        updated_at  = now();

COMMIT;
