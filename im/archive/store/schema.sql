-- Archive store schema for IM message archive (module I-ARCHIVE, domain im)
-- Partitioned by tenant_id; unique key on (tenant_id, group_id, seq).
-- Raw message payload is stored server-side only and never exposed to renderer processes.

CREATE TABLE IF NOT EXISTS im_archive_message (
  tenant_id    TEXT        NOT NULL,
  sdk_app_id   TEXT        NOT NULL,
  group_id     TEXT        NOT NULL,
  seq          BIGINT      NOT NULL,
  msg_id       TEXT        NOT NULL,
  sender_id    TEXT        NOT NULL,
  msg_type     TEXT        NOT NULL,
  payload      JSONB       NOT NULL,
  event_time   BIGINT      NOT NULL,
  ingested_at  BIGINT      NOT NULL,
  CONSTRAINT im_archive_message_pk PRIMARY KEY (tenant_id, group_id, seq),
  CONSTRAINT im_archive_message_group_seq_uk UNIQUE (tenant_id, group_id, seq)
) PARTITION BY LIST (tenant_id);

-- Per-tenant partition template. Each tenant gets its own partition so that
-- archives are never merged across tenants.
-- CREATE TABLE im_archive_message_t_<tenant> PARTITION OF im_archive_message
--   FOR VALUES IN ('<tenant_id>');

CREATE INDEX IF NOT EXISTS im_archive_message_tenant_idx
  ON im_archive_message (tenant_id);

CREATE INDEX IF NOT EXISTS im_archive_message_group_seq_idx
  ON im_archive_message (tenant_id, group_id, seq);

CREATE INDEX IF NOT EXISTS im_archive_message_msg_id_idx
  ON im_archive_message (tenant_id, msg_id);

-- Renderer-facing view: intentionally omits payload so raw messages are not
-- exposed to renderer processes.
CREATE OR REPLACE VIEW im_archive_message_view AS
SELECT
  tenant_id,
  group_id,
  seq,
  msg_id,
  sender_id,
  msg_type,
  event_time
FROM im_archive_message;
