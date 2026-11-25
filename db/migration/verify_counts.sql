-- db/migration/verify_counts.sql
-- G1.migration 数据校验：baseline-161 结构完整性 + 路由登记一致性 + 计数自洽。
-- 输出列：check_name / expected / actual / status（PASS 或 FAIL）。
-- 前置条件：migrate.py up 已执行（schema_migrations 与 baseline 表已存在）。
-- 由 migrate.py verify 解析最后一列 status，出现 FAIL 时以退出码 6 结束。

\echo '-- G1.migration verify: baseline-161 counts & routing integrity'

WITH core_tables(name) AS (
    VALUES ('tenant'),
           ('site'),
           ('department'),
           ('employee'),
           ('user_account'),
           ('role'),
           ('permission'),
           ('role_permission'),
           ('user_role'),
           ('team'),
           ('team_member'),
           ('shift_calendar')
),
check_results AS (
    -- 1. baseline 版本已登记
    SELECT 'baseline_version_registered' AS check_name,
           1::bigint AS expected,
           (SELECT count(*) FROM schema_migrations WHERE version = '0000')::bigint AS actual

    UNION ALL
    -- 2. 迁移版本无重复
    SELECT 'duplicate_migration_versions',
           0::bigint,
           (SELECT count(*) FROM (
                SELECT version FROM schema_migrations GROUP BY version HAVING count(*) > 1
            ) dup)::bigint

    UNION ALL
    -- 3. 迁移记录校验和非空
    SELECT 'migration_checksum_nulls',
           0::bigint,
           (SELECT count(*) FROM schema_migrations
             WHERE checksum IS NULL OR btrim(checksum) = '')::bigint

    UNION ALL
    -- 4. 核心表数量与冻结契约路由条目一致
    SELECT 'core_table_count',
           12::bigint,
           (SELECT count(*) FROM core_tables)::bigint

    UNION ALL
    -- 5. 核心表在 pg catalog 中真实存在
    SELECT 'core_tables_missing_in_catalog',
           0::bigint,
           (SELECT count(*) FROM core_tables c WHERE to_regclass(c.name) IS NULL)::bigint

    UNION ALL
    -- 6. 除 tenant 外每张核心表都有 tenant_id
    SELECT 'core_tables_missing_tenant_id',
           0::bigint,
           (SELECT count(*) FROM core_tables c
             WHERE c.name <> 'tenant'
               AND NOT EXISTS (
                   SELECT 1 FROM information_schema.columns col
                    WHERE col.table_schema = current_schema()
                      AND col.table_name = c.name
                      AND col.column_name = 'tenant_id'
               ))::bigint

    UNION ALL
    -- 7. 每张核心表都有主键
    SELECT 'core_tables_without_primary_key',
           0::bigint,
           (SELECT count(*) FROM core_tables c
             WHERE NOT EXISTS (
                   SELECT 1
                     FROM pg_index i
                     JOIN pg_class t ON t.oid = i.indrelid
                     JOIN pg_namespace n ON n.oid = t.relnamespace
                    WHERE t.relname = c.name
                      AND n.nspname = current_schema()
                      AND i.indisprimary
               ))::bigint

    UNION ALL
    -- 8. 路由登记覆盖全部核心表
    SELECT 'partition_route_missing_tables',
           0::bigint,
           (SELECT count(*) FROM core_tables c
             WHERE NOT EXISTS (SELECT 1 FROM partition_route p WHERE p.table_name = c.name))::bigint

    UNION ALL
    -- 9. 路由登记条目数与核心表数一致
    SELECT 'partition_route_entry_count',
           12::bigint,
           (SELECT count(*) FROM partition_route)::bigint

    UNION ALL
    -- 10. 路由登记里不存在孤儿表（登记了却不存在）
    SELECT 'partition_route_orphan_entries',
           0::bigint,
           (SELECT count(*) FROM partition_route p WHERE to_regclass(p.table_name) IS NULL)::bigint

    UNION ALL
    -- 11. 放置决策全部为 ALL_TIME_TENANT_NORMAL
    SELECT 'partition_route_non_tenant_normal',
           0::bigint,
           (SELECT count(*) FROM partition_route WHERE decision <> 'ALL_TIME_TENANT_NORMAL')::bigint

    UNION ALL
    -- 12. 路由单元全部指向 tenant_shard
    SELECT 'partition_route_non_tenant_shard',
           0::bigint,
           (SELECT count(*) FROM partition_route WHERE physical_scope <> 'tenant_shard')::bigint

    UNION ALL
    -- 13. 契约中带业务时间列的表必须登记业务时间列
    SELECT 'partition_route_missing_business_time',
           0::bigint,
           (SELECT count(*) FROM partition_route
             WHERE table_name IN ('employee', 'team_member', 'shift_calendar')
               AND (business_time_columns IS NULL OR cardinality(business_time_columns) = 0))::bigint

    UNION ALL
    -- 14. 契约中无业务时间列的表不得登记业务时间列
    SELECT 'partition_route_unexpected_business_time',
           0::bigint,
           (SELECT count(*) FROM partition_route
             WHERE table_name IN ('tenant', 'site', 'department', 'user_account', 'role',
                                  'permission', 'role_permission', 'user_role', 'team')
               AND business_time_columns IS NOT NULL)::bigint

    UNION ALL
    -- 15. 不存在绕开 tenant 的外键：核心表 tenant_id 必须非空（tenant 自身除外）
    SELECT 'core_tables_nullable_tenant_id',
           0::bigint,
           (SELECT count(*) FROM information_schema.columns col
             WHERE col.table_schema = current_schema()
               AND col.column_name = 'tenant_id'
               AND col.table_name IN (SELECT name FROM core_tables WHERE name <> 'tenant')
               AND col.is_nullable = 'YES')::bigint

    UNION ALL
    -- 16. 员工雇佣期不自洽的行数
    SELECT 'employee_invalid_period_rows',
           0::bigint,
           (SELECT count(*) FROM employee WHERE left_on IS NOT NULL AND left_on < hired_on)::bigint

    UNION ALL
    -- 17. 班组有效期不自洽的行数
    SELECT 'team_member_invalid_period_rows',
           0::bigint,
           (SELECT count(*) FROM team_member WHERE valid_to IS NOT NULL AND valid_to < valid_from)::bigint

    UNION ALL
    -- 18. 班次起止时间不自洽的行数
    SELECT 'shift_calendar_invalid_period_rows',
           0::bigint,
           (SELECT count(*) FROM shift_calendar WHERE ends_at <= starts_at)::bigint

    UNION ALL
    -- 19. 员工指向不存在的工厂（孤儿引用）
    SELECT 'employee_orphan_site_rows',
           0::bigint,
           (SELECT count(*) FROM employee e
             WHERE NOT EXISTS (SELECT 1 FROM site s WHERE s.id = e.site_id))::bigint

    UNION ALL
    -- 20. 班组成员指向不存在的员工（孤儿引用）
    SELECT 'team_member_orphan_employee_rows',
           0::bigint,
           (SELECT count(*) FROM team_member tm
             WHERE NOT EXISTS (SELECT 1 FROM employee e WHERE e.id = tm.employee_id))::bigint
)
SELECT check_name,
       expected,
       actual,
       CASE WHEN expected = actual THEN 'PASS' ELSE 'FAIL' END AS status
  FROM check_results
 ORDER BY check_name;
