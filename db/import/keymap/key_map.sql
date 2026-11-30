-- T-X0-key-map: legacy key -> new UUID mapping table
-- Module: TNET / domain: import
-- Provides a persistent, queryable mapping from legacy table keys (as produced
-- by T-X0-stage staging) to freshly generated UUIDs used throughout the import
-- pipeline.

CREATE TABLE IF NOT EXISTS tnet_import_key_map (
    id              BIGSERIAL PRIMARY KEY,
    legacy_key      TEXT        NOT NULL,
    legacy_source   TEXT        NOT NULL DEFAULT 'stage',
    new_uuid        UUID        NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_tnet_import_key_map_key UNIQUE (legacy_source, legacy_key)
);

CREATE INDEX IF NOT EXISTS idx_tnet_import_key_map_legacy_key
    ON tnet_import_key_map (legacy_key);

CREATE INDEX IF NOT EXISTS idx_tnet_import_key_map_new_uuid
    ON tnet_import_key_map (new_uuid);

-- Keep updated_at fresh on upsert.
CREATE OR REPLACE FUNCTION tnet_import_key_map_touch_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at := now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_tnet_import_key_map_touch ON tnet_import_key_map;
CREATE TRIGGER trg_tnet_import_key_map_touch
    BEFORE UPDATE ON tnet_import_key_map
    FOR EACH ROW
    EXECUTE FUNCTION tnet_import_key_map_touch_updated_at();

-- Idempotent upsert: same legacy key always resolves to the same UUID.
-- Usage: SELECT tnet_import_key_map_upsert('orders:42', 'stage', '...uuid...');
CREATE OR REPLACE FUNCTION tnet_import_key_map_upsert(
    p_legacy_key    TEXT,
    p_legacy_source TEXT,
    p_new_uuid      UUID
) RETURNS UUID AS $$
DECLARE
    v_uuid UUID;
BEGIN
    INSERT INTO tnet_import_key_map (legacy_key, legacy_source, new_uuid)
    VALUES (p_legacy_key, p_legacy_source, p_new_uuid)
    ON CONFLICT (legacy_source, legacy_key)
    DO UPDATE SET new_uuid = tnet_import_key_map.new_uuid
    RETURNING new_uuid INTO v_uuid;
    RETURN v_uuid;
END;
$$ LANGUAGE plpgsql;
