-- auth.ddl.sql
-- Auth domain schema: credentials + sessions.
-- Idempotent: safe to run against an empty database or an existing one.

BEGIN;

CREATE TABLE IF NOT EXISTS auth_credential (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    username        TEXT NOT NULL,
    password_hash   TEXT NOT NULL,
    role            TEXT NOT NULL DEFAULT 'admin',
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until    TIMESTAMPTZ,
    last_login_at   TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT auth_credential_username_not_blank CHECK (length(btrim(username)) > 0),
    CONSTRAINT auth_credential_password_hash_not_blank CHECK (length(btrim(password_hash)) > 0),
    CONSTRAINT auth_credential_username_tenant_uniq UNIQUE (tenant_id, username)
);

CREATE INDEX IF NOT EXISTS auth_credential_tenant_idx
    ON auth_credential (tenant_id);

CREATE INDEX IF NOT EXISTS auth_credential_username_idx
    ON auth_credential (username);

CREATE TABLE IF NOT EXISTS auth_session (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    credential_id UUID NOT NULL REFERENCES auth_credential (id) ON DELETE CASCADE,
    tenant_id     UUID NOT NULL,
    token_hash    TEXT NOT NULL,
    user_agent    TEXT,
    ip_address    TEXT,
    issued_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at    TIMESTAMPTZ NOT NULL,
    revoked_at    TIMESTAMPTZ,
    CONSTRAINT auth_session_token_hash_not_blank CHECK (length(btrim(token_hash)) > 0),
    CONSTRAINT auth_session_token_hash_uniq UNIQUE (token_hash),
    CONSTRAINT auth_session_expiry_after_issue CHECK (expires_at > issued_at)
);

CREATE INDEX IF NOT EXISTS auth_session_credential_idx
    ON auth_session (credential_id);

CREATE INDEX IF NOT EXISTS auth_session_tenant_idx
    ON auth_session (tenant_id);

CREATE INDEX IF NOT EXISTS auth_session_expires_idx
    ON auth_session (expires_at);

COMMIT;
