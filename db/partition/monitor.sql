-- cloud/db/partition/monitor.sql
-- 分区健康监控（只读）：给 maintain.ts 的核验与告警查询用。
-- 口径（2026-11-28 与 maintain.test.ts 对齐）：
--   1. 缺分区：当前月/次月应有分区而不存在（写入会掉进 DEFAULT 或报错）
--   2. DEFAULT 行数：任何行落进 DEFAULT 分区都说明分区缺失或时间越界
--   3. 最老数据时间：用于判断补录窗口
--   4. 分区边界无缝/不重叠：相邻分区 next_bracket = 上一个 bracket
--   5. 锁等待与叶子膨胀：pg_stat_* 视图（PostgreSQL 14+）
-- 只读、不安装 pg_cron、不创建任何定时任务（验收红线）。

-- ① 月分区边界连续性 + 覆盖检查（以 journal_line 为示例表，其余分区表同构）
WITH bounds AS (
  SELECT
    pt.relname                AS partition_name,
    (regexp_match(pg_get_expr(c.relpartbound, c.oid),
                  'FOR VALUES FROM \(''([^'']+)''\) TO \(''([^'']+)''\)'))[1]::timestamptz AS bracket_lo,
    (regexp_match(pg_get_expr(c.relpartbound, c.oid),
                  'FOR VALUES FROM \(''([^'']+)''\) TO \(''([^'']+)''\)'))[2]::timestamptz AS bracket_hi
  FROM pg_class c
  JOIN pg_inherits i ON i.inhrelid = c.oid
  JOIN pg_class pt  ON pt.oid = i.inhparent
  WHERE pt.relname = 'journal_line'
)
SELECT
  partition_name,
  bracket_lo,
  bracket_hi,
  lag(bracket_hi) OVER (ORDER BY bracket_lo) AS prev_hi,
  CASE
    WHEN lag(bracket_hi) OVER (ORDER BY bracket_lo) IS NULL THEN 'FIRST'
    WHEN lag(bracket_hi) OVER (ORDER BY bracket_lo) = bracket_lo THEN 'SEAMLESS'
    ELSE 'GAP_OR_OVERLAP'
  END AS seam_status
FROM bounds
ORDER BY bracket_lo;

-- ② 缺分区预警：现在 + 60~90 天内应有而未建的月分区
SELECT format('%s_%s', 'journal_line', to_char(g, 'YYYY_MM')) AS expected_partition,
       g::date AS month_start,
       'MISSING' AS status
FROM generate_series(
       date_trunc('month', now()),
       date_trunc('month', now()) + interval '90 days',
       interval '1 month') AS g
WHERE NOT EXISTS (
  SELECT 1 FROM pg_class c WHERE c.relname = format('%s_%s', 'journal_line', to_char(g, 'YYYY_MM'))
);

-- ③ DEFAULT 分区行数（>0 即有写入掉分区）
SELECT 'journal_line_default' AS partition_name,
       count(*) AS rows_in_default
FROM journal_line_default;

-- ④ 最老数据时间（补录窗口判断）
SELECT min(created_at) AS oldest_row_time,
       pg_size_pretty(pg_total_relation_size('journal_line')) AS total_size
FROM journal_line;

-- ⑤ 锁等待（维护任务运行中是否被阻塞）
SELECT wait_event_type, wait_event, count(*) AS waiting_backends
FROM pg_stat_activity
WHERE datname = current_database() AND wait_event_type IS NOT NULL
GROUP BY wait_event_type, wait_event
ORDER BY waiting_backends DESC
LIMIT 10;

-- ⑥ 叶子膨胀粗估（last_analyze 距今越久、n_dead_tup 越大越需要维护）
SELECT relname, n_live_tup, n_dead_tup,
       round(n_dead_tup::numeric / GREATEST(n_live_tup, 1) * 100, 1) AS dead_pct,
       last_analyze
FROM pg_stat_user_tables
WHERE relname LIKE 'journal_line%'
ORDER BY n_dead_tup DESC
LIMIT 10;
