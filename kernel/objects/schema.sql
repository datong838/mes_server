-- Z1-object-model: kernel object model schema (PostgreSQL dialect)
-- Domain: kernel / module K-OBJ
-- All tables are tenant-scoped; every object carries a stable UUID identity.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ---------------------------------------------------------------------------
-- object_type: registry of object kinds (e.g. 'work_order', 'asset')
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS object_type (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID        NOT NULL,
    name            TEXT        NOT NULL,
    display_name    TEXT        NOT NULL,
    description     TEXT,
    schema_version  INTEGER     NOT NULL DEFAULT 1,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT object_type_name_not_blank CHECK (length(btrim(name)) > 0),
    CONSTRAINT object_type_schema_version_positive CHECK (schema_version > 0),
    CONSTRAINT object_type_tenant_name_unique UNIQUE (tenant_id, name)
);

-- ---------------------------------------------------------------------------
-- object: concrete instance of an object_type
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS object (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID        NOT NULL,
    object_type_id  UUID        NOT NULL REFERENCES object_type (id) ON DELETE RESTRICT,
    external_key    TEXT,
    status          TEXT        NOT NULL DEFAULT 'active',
    attributes      JSONB       NOT NULL DEFAULT '{}'::jsonb,
    version         INTEGER     NOT NULL DEFAULT 1,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT object_status_allowed CHECK (status IN ('active', 'archived', 'deleted')),
    CONSTRAINT object_version_positive CHECK (version > 0),
    CONSTRAINT object_attributes_is_object CHECK (jsonb_typeof(attributes) = 'object'),
    CONSTRAINT object_tenant_external_key_unique UNIQUE (tenant_id, external_key)
);

CREATE INDEX IF NOT EXISTS object_tenant_type_idx ON object (tenant_id, object_type_id);
CREATE INDEX IF NOT EXISTS object_tenant_status_idx ON object (tenant_id, status);
CREATE INDEX IF NOT EXISTS object_attributes_gin_idx ON object USING GIN (attributes);

-- ---------------------------------------------------------------------------
-- object_link: directed relation between two objects
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS object_link (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID        NOT NULL,
    from_object_id  UUID        NOT NULL REFERENCES object (id) ON DELETE CASCADE,
    to_object_id    UUID        NOT NULL REFERENCES object (id) ON DELETE CASCADE,
    relation        TEXT        NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT object_link_relation_not_blank CHECK (length(btrim(relation)) > 0),
    CONSTRAINT object_link_no_self CHECK (from_object_id <> to_object_id),
    CONSTRAINT object_link_unique UNIQUE (tenant_id, from_object_id, to_object_id, relation)
);

CREATE INDEX IF NOT EXISTS object_link_from_idx ON object_link (tenant_id, from_object_id);
CREATE INDEX IF NOT EXISTS object_link_to_idx ON object_link (tenant_id, to_object_id);

-- ---------------------------------------------------------------------------
-- object_event: append-only audit trail for object mutations
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS object_event (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID        NOT NULL,
    object_id       UUID        NOT NULL REFERENCES object (id) ON DELETE CASCADE,
    event_type      TEXT        NOT NULL,
    payload         JSONB       NOT NULL DEFAULT '{}'::jsonb,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT object_event_type_not_blank CHECK (length(btrim(event_type)) > 0),
    CONSTRAINT object_event_payload_is_object CHECK (jsonb_typeof(payload) = 'object')
);

CREATE INDEX IF NOT EXISTS object_event_object_idx ON object_event (tenant_id, object_id, occurred_at DESC);
