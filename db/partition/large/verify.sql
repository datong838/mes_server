-- =============================================================================
-- T-G3-partition-large3 :: verify.sql
-- READ-ONLY verification of the declarative structure in partition.sql.
-- No DDL, no DML, no backfill: every statement below is a catalog query or an
-- EXPLAIN without ANALYZE, therefore nothing is written or scanned.
-- =============================================================================

-- V1 --------------------------------------------------------------------------
-- Partition strategy and partition key of all partitioned tables.
-- Expect: 5 rows, every row has part_strategy = r and RANGE (created_at).
SELECT c.relname                     AS table_name,
       p.partstrat                   AS part_strategy,
       pg_get_partkeydef(c.oid)      AS partition_key
FROM pg_partitioned_table p
JOIN pg_class c ON c.oid = p.partrelid
WHERE c.relname IN ('labor_entry',
                    'production_report',
                    'production_report_line',
                    'journal',
                    'journal_line')
ORDER BY 1;

-- V2 --------------------------------------------------------------------------
-- Declared monthly children and their bounds (seed set 2024-01 .. 2024-03).
SELECT parent.relname                             AS parent_table,
       child.relname                              AS partition_name,
       pg_get_expr(child.relpartbound, child.oid) AS bounds
FROM pg_inherits i
JOIN pg_class parent ON parent.oid = i.inhparent
JOIN pg_class child  ON child.oid  = i.inhrelid
WHERE parent.relname IN ('labor_entry',
                         'production_report',
                         'production_report_line',
                         'journal',
                         'journal_line')
ORDER BY 1, 2;

-- V3 --------------------------------------------------------------------------
-- Every bound must sit on a UTC month boundary (-01 00:00:00+00).
-- Expect: 0 rows.
WITH p AS (
  SELECT parent.relname                             AS parent_table,
         child.relname                              AS partition_name,
         pg_get_expr(child.relpartbound, child.oid) AS bounds
  FROM pg_inherits i
  JOIN pg_class parent ON parent.oid = i.inhparent
  JOIN pg_class child  ON child.oid  = i.inhrelid
  WHERE parent.relname IN ('labor_entry',
                           'production_report',
                           'production_report_line',
                           'journal',
                           'journal_line')
)
SELECT parent_table, partition_name, bounds
FROM p
WHERE bounds NOT LIKE 'FOR VALUES FROM (%'
   OR bounds NOT LIKE '%TO (%'
   OR bounds NOT LIKE '%-01 00:00:00+00%'
   OR bounds NOT LIKE '%TO (%-01 00:00:00+00%'
ORDER BY 1, 2;

-- V4 --------------------------------------------------------------------------
-- K1: every PK / UNIQUE constraint contains the partition key created_at.
-- Expect: has_created_at = true on every returned row.
SELECT conrelid::regclass::text            AS table_name,
       conname,
       contype,
       pg_get_constraintdef(oid)           AS definition,
       conkey @> ARRAY[
         (SELECT a.attnum FROM pg_attribute a
           WHERE a.attrelid = conrelid AND a.attname = 'created_at')
       ]                                   AS has_created_at
FROM pg_constraint
WHERE conrelid IN ('labor_entry'::regclass,
                   'production_report'::regclass,
                   'production_report_line'::regclass,
                   'journal'::regclass,
                   'journal_line'::regclass)
  AND contype IN ('p', 'u')
ORDER BY 1, 2;

-- V5 --------------------------------------------------------------------------
-- K2: composite (tenant_id, created_at) index on the three large tables.
-- Expect: exactly 3 rows.
SELECT t.tbl                                  AS table_name,
       i.indexrelid::regclass::text           AS index_name,
       pg_get_indexdef(i.indexrelid)          AS definition
FROM (VALUES ('labor_entry'),
             ('production_report'),
             ('journal_line')) AS t(tbl)
JOIN pg_class c ON c.relname = t.tbl AND c.relkind = 'p'
JOIN pg_index i ON i.indrelid = c.oid
WHERE pg_get_indexdef(i.indexrelid) LIKE '%(tenant_id, created_at)%'
ORDER BY 1, 2;

-- V6 --------------------------------------------------------------------------
-- K3: referencing tables carry the routing value in the FK.
-- Expect: production_report_line(report_id, created_at) and
--         journal_line(journal_id, created_at).
SELECT conrelid::regclass::text AS child_table,
       conname,
       pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE contype = 'f'
  AND conrelid IN ('production_report_line'::regclass,
                   'journal_line'::regclass)
ORDER BY 1, 2;

-- V7 --------------------------------------------------------------------------
-- No DEFAULT partition, no gap-catching partition: routing bugs must surface.
-- Expect: 0 rows.
SELECT child.relname AS offending_partition
FROM pg_inherits i
JOIN pg_class parent ON parent.oid = i.inhparent
JOIN pg_class child  ON child.oid  = i.inhrelid
WHERE parent.relname IN ('labor_entry',
                         'production_report',
                         'production_report_line',
                         'journal',
                         'journal_line')
  AND (child.relname LIKE '%default%' OR pg_get_expr(child.relpartbound, child.oid) = 'DEFAULT')
ORDER BY 1;

-- V8 --------------------------------------------------------------------------
-- K4: id issued by the identity registry is unique over time.
-- Expect: rows = distinct_ids on every entity.
SELECT 'labor_entry' AS entity, count(*) AS rows, count(DISTINCT id) AS distinct_ids
FROM labor_entry
WHERE created_at >= '2024-03-01 00:00:00+00' AND created_at < '2024-04-01 00:00:00+00'
UNION ALL
SELECT 'production_report', count(*), count(DISTINCT id)
FROM production_report
WHERE created_at >= '2024-03-01 00:00:00+00' AND created_at < '2024-04-01 00:00:00+00'
UNION ALL
SELECT 'journal_line', count(*), count(DISTINCT id)
FROM journal_line
WHERE created_at >= '2024-03-01 00:00:00+00' AND created_at < '2024-04-01 00:00:00+00';

-- =============================================================================
-- EXPLAIN pruning checks -- the three T-G3-key-contract query paths.
-- Each EXPLAIN is planning-only (no ANALYZE), so no data is read or written.
-- Expected plan: Append over exactly the target month partition, e.g. only
-- *_p202403 for the 2024-03 window, and Partition Pruning removing the rest.
-- =============================================================================

-- P1 path: tenant + time range (primary hot path)
EXPLAIN (COSTS OFF)
SELECT id, tenant_id, worker_id, work_order_id, hours, created_at
FROM labor_entry
WHERE tenant_id = 42
  AND created_at >= '2024-03-01 00:00:00+00'
  AND created_at <  '2024-04-01 00:00:00+00';

-- P2 path: business key + time range (natural key lookup)
EXPLAIN (COSTS OFF)
SELECT id, tenant_id, report_no, reported_qty, created_at
FROM production_report
WHERE tenant_id = 42
  AND report_no = 'RPT-2024-000123'
  AND created_at >= '2024-03-01 00:00:00+00'
  AND created_at <  '2024-04-01 00:00:00+00';

-- P3 path: id + routing value (point lookup must stay in one partition)
EXPLAIN (COSTS OFF)
SELECT id, tenant_id, journal_id, line_no, invoice_no, amount, created_at
FROM journal_line
WHERE id = 9876543210123
  AND created_at >= '2024-03-01 00:00:00+00'
  AND created_at <  '2024-04-01 00:00:00+00';

-- P4 path: partition-local join via the routing value
EXPLAIN (COSTS OFF)
SELECT r.id, l.id, l.item_id, l.qty
FROM production_report r
JOIN production_report_line l
  ON l.report_id = r.id
 AND l.created_at = r.created_at
WHERE r.tenant_id = 42
  AND r.created_at >= '2024-03-01 00:00:00+00'
  AND r.created_at <  '2024-04-01 00:00:00+00';
