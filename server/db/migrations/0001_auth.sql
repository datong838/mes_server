-- 0001_auth.sql —— 鉴权表（每个分片库执行）
-- 来源：ws/cloud/db/auth/auth.ddl.sql（T-auth.seed，已 done）
-- M3 定案改动：
--   ① tenant_id TEXT → uuid（FIELD-CONTRACT 硬约束）
--   ② 新增 token_kind（access/refresh），双 token 定案的直接结果
-- 幂等：可重复执行

BEGIN;

CREATE SCHEMA IF NOT EXISTS auth;

-- 租户（全库 tenant_id 的外键锚点，必须最先建）
CREATE TABLE IF NOT EXISTS auth.tenant (
    tenant_id  uuid PRIMARY KEY,
    name       TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'active'
               CHECK (status IN ('active', 'suspended', 'deleted')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 凭证：password_hash 必须是 bcrypt（正则约束由库强制）
CREATE TABLE IF NOT EXISTS auth.auth_credential (
    credential_id   TEXT PRIMARY KEY,
    tenant_id       uuid NOT NULL REFERENCES auth.tenant (tenant_id) ON DELETE CASCADE,
    username        TEXT NOT NULL,
    password_hash   TEXT NOT NULL,
    role            TEXT NOT NULL DEFAULT 'user'
                    CHECK (role IN ('admin', 'user', 'service')),
    status          TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'disabled', 'locked')),
    failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
    last_login_at   TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT auth_credential_password_hash_bcrypt
        CHECK (password_hash ~ '^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$'),
    CONSTRAINT auth_credential_tenant_username_uniq UNIQUE (tenant_id, username)
);

CREATE INDEX IF NOT EXISTS auth_credential_tenant_idx
    ON auth.auth_credential (tenant_id);

-- 会话：只存 token 的 sha256，永不存明文
CREATE TABLE IF NOT EXISTS auth.auth_session (
    session_id    TEXT PRIMARY KEY,
    credential_id TEXT NOT NULL REFERENCES auth.auth_credential (credential_id) ON DELETE CASCADE,
    tenant_id     uuid NOT NULL REFERENCES auth.tenant (tenant_id) ON DELETE CASCADE,
    token_hash    TEXT NOT NULL,
    token_kind    TEXT NOT NULL CHECK (token_kind IN ('access', 'refresh')),
    status        TEXT NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active', 'revoked', 'expired')),
    issued_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at    TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS auth_session_credential_idx
    ON auth.auth_session (credential_id, status);

CREATE INDEX IF NOT EXISTS auth_session_hash_idx
    ON auth.auth_session (token_hash);

COMMIT;
