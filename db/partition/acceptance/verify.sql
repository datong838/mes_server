-- Partition acceptance P01-P10 verification SQL (isolated environment only).
-- Each section is read-only or runs inside a transaction that is rolled back.
-- Do NOT run against production.

\set ON_ERROR_STOP on

-- =====================================================================
-- P01: field contract / all partition keys
-- =====================================================================
-- P01.1 every partitioned table exposes its full partition key set
SELECT c.relname AS partitioned_table,
       pg_get_partkeydef(c.oid) AS partition_key_def
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'p'
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
ORDER BY c.relname;

-- P01.2 field contract: column name / type / nullability per partitioned table
SELECT c.relname AS partitioned_table,
       a.attname AS column_name,
       format_type(a.atttypid, a.atttypmod) AS column_type,
       a.attnotnull AS not_null
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
WHERE c.relkind = 'p'
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
ORDER BY c.relname, a.attnum;

-- =====================================================================
-- P02: full-time idempotent duplicate rejection
-- =====================================================================
-- P02.1 unique / primary constraints that back idempotency
SELECT conrelid::regclass AS tbl,
       conname,
       pg_get_constraintdef(oid) AS def
FROM pg_constraint
WHERE contype IN ('u', 'p')
  AND conrelid::regclass::text LIKE '%partition%'
ORDER BY 1, 2;

-- P02.2 duplicate insert across partitions must be rejected (rolled back)
BEGIN;
-- INSERT INTO <partitioned_table> (business_key, ...) VALUES (<same key>, ...);
-- INSERT INTO <partitioned_table> (business_key, ...) VALUES (<same key>, ...);  -- expect unique_violation
ROLLBACK;

-- =====================================================================
-- P03: month boundary + multi-factory timezone + cross-night-shift backfill
-- =====================================================================
-- P03.1 partition bounds per table
SELECT parent.relname AS parent_table,
       child.relname AS partition_name,
       pg_get_expr(child.relpartbound, child.oid) AS bounds
FROM pg_inherits i
JOIN pg_class parent ON parent.oid = i.inhparent
JOIN pg_class child  ON child.oid  = i.inhrelid
WHERE parent.relkind = 'p'
ORDER BY parent.relname, child.relname;

-- P03.2 boundary routing check (rolled back)
BEGIN;
-- INSERT INTO <partitioned_table> (ts, ...) VALUES ('2024-01-31 23:59:59+00', ...);
-- INSERT INTO <partitioned_table> (ts, ...) VALUES ('2024-02-01 00:00:00+00', ...);
-- SELECT tableoid::regclass, ts FROM <partitioned_table> WHERE ts >= '2024-01-31' AND ts < '2024-02-02';
ROLLBACK;

-- =====================================================================
-- P04: in-place attach + dependency pointing + rollback
-- =====================================================================
-- P04.1 attached partitions and their bound expressions
SELECT child.relname AS partition_name,
       pg_get_expr(child.relpartbound, child.oid) AS bounds,
       child.relfilenode IS NOT NULL AS has_storage
FROM pg_inherits i
JOIN pg_class child ON child.oid = i.inhrelid
ORDER BY child.relname;

-- P04.2 attach / detach round-trip (rolled back)
BEGIN;
-- ALTER TABLE <parent> ATTACH PARTITION <child> FOR VALUES FROM (...) TO (...);
-- ALTER TABLE <parent> DETACH PARTITION <child>;
ROLLBACK;

-- =====================================================================
-- P05: DEFAULT / CHECK attach lock and duration
-- =====================================================================
-- P05.1 DEFAULT partition presence
SELECT child.relname AS partition_name,
       pg_get_expr(child.relpartbound, child.oid) AS bounds
FROM pg_inherits i
JOIN pg_class child ON child.oid = i.inhrelid
WHERE pg_get_expr(child.relpartbound, child.oid) = 'DEFAULT';

-- P05.2 attach duration measured under lock_timeout (rolled back)
BEGIN;
SET LOCAL lock_timeout = '5s';
-- \timing on
-- ALTER TABLE <parent> ATTACH PARTITION <child> FOR VALUES FROM (...) TO (...);
-- \timing off
ROLLBACK;

-- =====================================================================
-- P06: concurrent detach + long transaction + FINALIZE
-- =====================================================================
-- P06.1 pending detach state
SELECT child.relname AS partition_name,
       child.relpartbound IS NOT NULL AS still_bound
FROM pg_inherits i
JOIN pg_class child ON child.oid = i.inhrelid
ORDER BY child.relname;

-- P06.2 detach FINALIZE under a concurrent long transaction (rolled back)
BEGIN;
-- ALTER TABLE <parent> DETACH PARTITION <child> CONCURRENTLY;
-- ALTER TABLE <parent> DETACH PARTITION <child> FINALIZE;
ROLLBACK;

-- =====================================================================
-- P07: child-table online index build + parent index attach
-- =====================================================================
-- P07.1 partitioned indexes and their child indexes
SELECT pi.relname AS parent_index,
       ci.relname AS child_index,
       ci.relkind AS child_relkind
FROM pg_index x
JOIN pg_class pi ON pi.oid = x.indexrelid
JOIN pg_inherits i ON i.inhparent = pi.oid
JOIN pg_class ci ON ci.oid = i.inhrelid
ORDER BY pi.relname, ci.relname;

-- P07.2 online build + attach (rolled back)
BEGIN;
-- CREATE INDEX CONCURRENTLY <child_idx> ON <child> (...);
-- ALTER INDEX <parent_idx> ATTACH PARTITION <child_idx>;
ROLLBACK;

-- =====================================================================
-- P08: parent ANALYZE ONLY and leaf maintenance
-- =====================================================================
-- P08.1 statistics freshness per relation
SELECT c.relname AS relation,
       c.relkind AS relkind,
       s.last_analyze,
       s.last_autoanalyze
FROM pg_class c
LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
WHERE c.relkind IN ('p', 'r')
ORDER BY c.relname;

-- P08.2 ANALYZE ONLY on parent must not recurse into leaves
-- ANALYZE ONLY <parent>;
-- SELECT relname, last_analyze FROM pg_stat_user_tables WHERE relname LIKE '<parent>%';

-- =====================================================================
-- P09: generic/custom + partitionwise measured; key-principle pruning
-- =====================================================================
-- P09.1 generic vs custom plan and partitionwise setting
SHOW plan_cache_mode;
SHOW enable_partitionwise_join;
SHOW enable_partitionwise_aggregate;

-- P09.2 KEY PRINCIPLE: tenant_id + partition key MUST prune to target month
EXPLAIN (COSTS OFF)
SELECT * FROM <partitioned_table>
WHERE tenant_id = :tenant_id
  AND ts >= :month_start
  AND ts <  :month_end;
-- Expect: only the target month partition appears in the plan.

-- P09.3 KEY PRINCIPLE: bare UUID query MUST be rejected by the gate
-- SELECT * FROM <partitioned_table> WHERE id = :uuid;
-- Expect: gate rejects (missing tenant_id + partition key). No automatic pruning promised.

-- =====================================================================
-- P10: post-archive balance / lineage / payroll / energy recompute
-- =====================================================================
-- P10.1 archived partition inventory
SELECT child.relname AS partition_name,
       pg_get_expr(child.relpartbound, child.oid) AS bounds
FROM pg_inherits i
JOIN pg_class child ON child.oid = i.inhrelid
ORDER BY child.relname;

-- P10.2 recompute parity (rolled back)
BEGIN;
-- SELECT * FROM recompute_balance(:tenant_id, :period) EXCEPT SELECT * FROM baseline_balance(:tenant_id, :period);
-- SELECT * FROM recompute_lineage(:tenant_id, :period) EXCEPT SELECT * FROM baseline_lineage(:tenant_id, :period);
-- SELECT * FROM recompute_payroll(:tenant_id, :period) EXCEPT SELECT * FROM baseline_payroll(:tenant_id, :period);
-- SELECT * FROM recompute_energy(:tenant_id, :period)  EXCEPT SELECT * FROM baseline_energy(:tenant_id, :period);
ROLLBACK;
