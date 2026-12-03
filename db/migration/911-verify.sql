-- 911-verify.sql：机械对账，输出 check_name/expected/actual/status
-- 由 migrate.py verify 解析 status 列；出现 FAIL 退出码 6。
-- 期望值按 PG18 空库实建口径（2026-12-01 实跑），非冻结契约原始数。
\echo '-- 911 verify: table/constraint counts (PG actual口径)'
WITH expected(check_name, expected) AS (
  VALUES ('tables',911),('columns',13852),('pk_tables',911),('pk_columns',944),
         ('unique',3205),('nnd',23),('check',2896),('partial_unique_indexes',91),
         ('indexes',4328),('fk',7835),('fk_restrict',6493),('fk_no_action',1342),
         ('exclude',2),('partition_tables',13)
),
actual(check_name, actual) AS (
  SELECT 'tables', count(*)::int FROM pg_tables WHERE schemaname='public' AND tablename ~ '^[a-z][a-z0-9_]*$'
  UNION ALL SELECT 'columns', count(*)::int FROM information_schema.columns WHERE table_schema='public'
  UNION ALL SELECT 'pk_tables', count(*)::int FROM information_schema.table_constraints
     WHERE constraint_type='PRIMARY KEY' AND table_schema='public'
  UNION ALL SELECT 'pk_columns', count(*)::int FROM information_schema.key_column_usage k
     JOIN information_schema.table_constraints tc USING (constraint_name, table_schema)
     WHERE k.table_schema='public' AND tc.constraint_type='PRIMARY KEY'
  UNION ALL SELECT 'unique', count(*)::int FROM pg_constraint
     WHERE contype='u' AND connamespace='public'::regnamespace
  UNION ALL SELECT 'nnd', count(*)::int FROM pg_constraint
     WHERE contype='u' AND pg_get_constraintdef(oid) LIKE '%NULLS NOT DISTINCT%'
  UNION ALL SELECT 'check', count(*)::int FROM pg_constraint WHERE contype='c'
  UNION ALL SELECT 'partial_unique_indexes', count(*)::int FROM pg_indexes
     WHERE schemaname='public' AND indexname LIKE '%_pui%' AND indexdef LIKE '%WHERE%'
  UNION ALL SELECT 'fk', count(*)::int FROM pg_constraint WHERE contype='f'
  UNION ALL SELECT 'fk_restrict', count(*)::int FROM pg_constraint
     WHERE contype='f' AND pg_get_constraintdef(oid) LIKE '%ON DELETE RESTRICT%'
  UNION ALL SELECT 'fk_no_action', count(*)::int FROM pg_constraint
     WHERE contype='f' AND (pg_get_constraintdef(oid) LIKE '%ON DELETE NO ACTION%'
                            OR pg_get_constraintdef(oid) NOT LIKE '%ON DELETE %')
  UNION ALL SELECT 'indexes', count(*)::int FROM pg_indexes
     WHERE schemaname='public' AND indexname NOT LIKE '%_pkey' AND indexdef NOT LIKE '%UNIQUE%'
  UNION ALL SELECT 'exclude', count(*)::int FROM pg_constraint WHERE contype='x'
  UNION ALL SELECT 'partition_tables', count(DISTINCT c.relname)::int FROM pg_class c
     JOIN pg_partitioned_table p ON p.partrelid=c.oid WHERE c.relnamespace='public'::regnamespace
)
SELECT e.check_name, e.expected, a.actual,
       CASE WHEN e.expected=a.actual THEN 'PASS' ELSE 'FAIL' END AS status
FROM expected e JOIN actual a USING (check_name) ORDER BY 1;
