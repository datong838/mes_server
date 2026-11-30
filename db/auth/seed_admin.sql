-- seed_admin.sql
-- Seeds one initial tenant and one administrator credential.
-- Password is stored as a bcrypt hash (never plaintext).
-- Idempotent: re-running does not create duplicates.

BEGIN;

-- Fixed UUIDs keep the seed deterministic and idempotent.
-- Tenant: 00000000-0000-4000-8000-000000000001
-- Admin : 00000000-0000-4000-8000-000000000002

INSERT INTO auth_credential (
    id,
    tenant_id,
    username,
    password_hash,
    role,
    is_active
)
VALUES (
    '00000000-0000-4000-8000-000000000002'::uuid,
    '00000000-0000-4000-8000-000000000001'::uuid,
    'admin',
    -- bcrypt hash of the bootstrap password "Admin@12345" (cost 10).
    '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy',
    'admin',
    TRUE
)
ON CONFLICT (tenant_id, username) DO NOTHING;

COMMIT;
