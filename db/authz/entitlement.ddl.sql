-- authz.entitlement: module entitlement table (idempotent DDL)
CREATE TABLE IF NOT EXISTS module_entitlement (
  tenant_id   TEXT        NOT NULL,
  module      TEXT        NOT NULL,
  enabled     BOOLEAN     NOT NULL DEFAULT FALSE,
  expires_at  TIMESTAMPTZ NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT module_entitlement_pkey PRIMARY KEY (tenant_id, module),
  CONSTRAINT module_entitlement_module_chk CHECK (module ~ '^[a-z][a-z0-9_.-]{0,63}$')
);

CREATE INDEX IF NOT EXISTS module_entitlement_tenant_enabled_idx
  ON module_entitlement (tenant_id, enabled);

-- audit log for entitlement changes
CREATE TABLE IF NOT EXISTS module_entitlement_audit (
  id          TEXT        NOT NULL,
  tenant_id   TEXT        NOT NULL,
  actor_id    TEXT        NOT NULL,
  action      TEXT        NOT NULL,
  module      TEXT        NOT NULL,
  enabled     BOOLEAN     NOT NULL,
  expires_at  TIMESTAMPTZ NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT module_entitlement_audit_pkey PRIMARY KEY (id),
  CONSTRAINT module_entitlement_audit_action_chk CHECK (action IN ('enable', 'disable'))
);

CREATE INDEX IF NOT EXISTS module_entitlement_audit_tenant_idx
  ON module_entitlement_audit (tenant_id, created_at DESC);
