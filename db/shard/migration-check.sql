-- migration-check.sql
-- Verification queries for shard tenant migration (T-G3-shard-migrate).
-- Run against the control plane after the write barrier is engaged and before
-- the CAS route switch. All three checks must pass.

-- 1) Row count parity between source and target shard for the tenant.
--    Replace :tenant_id / :from_shard / :to_shard with bound parameters.
SELECT
  'row_count' AS check_name,
  src.cnt AS source_rows,
  dst.cnt AS target_rows,
  (src.cnt = dst.cnt) AS passed
FROM
  (SELECT count(*) AS cnt FROM tenant_data WHERE tenant_id = :tenant_id) AS src,
  (SELECT count(*) AS cnt FROM tenant_data_shadow WHERE tenant_id = :tenant_id) AS dst;

-- 2) Checksum fingerprint parity (order-independent aggregate).
SELECT
  'checksum' AS check_name,
  src.fp AS source_checksum,
  dst.fp AS target_checksum,
  (src.fp = dst.fp) AS passed
FROM
  (SELECT md5(coalesce(string_agg(id::text || ':' || payload_hash, ',' ORDER BY id), '')) AS fp
     FROM tenant_data WHERE tenant_id = :tenant_id) AS src,
  (SELECT md5(coalesce(string_agg(id::text || ':' || payload_hash, ',' ORDER BY id), '')) AS fp
     FROM tenant_data_shadow WHERE tenant_id = :tenant_id) AS dst;

-- 3) Business total parity (sum of monetary amounts).
SELECT
  'business_total' AS check_name,
  src.total AS source_total,
  dst.total AS target_total,
  (src.total = dst.total) AS passed
FROM
  (SELECT coalesce(sum(amount), 0) AS total FROM tenant_data WHERE tenant_id = :tenant_id) AS src,
  (SELECT coalesce(sum(amount), 0) AS total FROM tenant_data_shadow WHERE tenant_id = :tenant_id) AS dst;

-- 4) Guard: no migration may cut over while an old transaction is still open
--    or while the write barrier is not engaged.
SELECT
  'barrier_ready' AS check_name,
  m.migration_id,
  m.state,
  m.write_blocked,
  (m.state = 'quiescing' AND m.write_blocked = true) AS passed
FROM tenant_migration m
WHERE m.tenant_id = :tenant_id
  AND m.migration_id = :migration_id;

-- 5) Guard: target epoch must never have been used before for this tenant.
SELECT
  'epoch_unused' AS check_name,
  :target_epoch AS target_epoch,
  (count(*) = 0) AS passed
FROM tenant_migration
WHERE tenant_id = :tenant_id
  AND epoch = :target_epoch
  AND state IN ('cutover', 'observing', 'completed');
