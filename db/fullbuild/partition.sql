-- =============================================================================
-- T-G2-fullbuild · TNET · db 域 · 分区脚本
-- -----------------------------------------------------------------------------
-- 前置：full.ddl 已执行（tnet.tnet_event_log / tnet.tnet_capacity_sample 为分区父表）
-- 内容：
--   1) 兜底 DEFAULT 分区（越界写入不失败，便于排障）
--   2) ensure_partitions()：按 month 预建分区（幂等，可被调度任务重复调用）
--   3) drop_partitions_before()：按保留期回收历史分区（默认 dry-run）
--   4) v_partition_inventory 视图：供 verify_all.sql / 运维巡检
-- 幂等性：全部 CREATE ... IF NOT EXISTS，函数 CREATE OR REPLACE，重复执行安全。
-- =============================================================================

SET client_min_messages = warning;
SET TIME ZONE 'UTC';

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. 兜底默认分区
--    注意：默认分区内若已存在某月的行，再创建该月分区会失败（需先迁移数据），
--          因此 ensure_partitions() 必须在每个月写入之前由调度任务提前跑。
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tnet.tnet_event_log_default
  PARTITION OF tnet.tnet_event_log DEFAULT;
CREATE TABLE IF NOT EXISTS tnet.tnet_capacity_sample_default
  PARTITION OF tnet.tnet_capacity_sample DEFAULT;

COMMENT ON TABLE tnet.tnet_event_log_default IS 'TNET 事件流水兜底分区（正常不应有数据）';
COMMENT ON TABLE tnet.tnet_capacity_sample_default IS 'TNET 容量采样兜底分区（正常不应有数据）';

-- -----------------------------------------------------------------------------
-- 2. 分区维护函数：预建未来 p_months 个月的月分区
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tnet.ensure_partitions(
  p_months integer     DEFAULT 6,
  p_from   timestamptz DEFAULT date_trunc('month', now())
)
RETURNS TABLE (
  partition_name text,
  parent_table   text,
  range_start    timestamptz,
  range_end      timestamptz
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_parent text;
  v_col    text;
  v_start  timestamptz;
  v_end    timestamptz;
  v_child  text;
  i        integer;
BEGIN
  IF p_months IS NULL OR p_months < 1 OR p_months > 60 THEN
    RAISE EXCEPTION 'TNET_PARTITION_RANGE: p_months 必须在 1..60 之间，收到 %', p_months
      USING ERRCODE = '22023';
  END IF;

  IF p_from IS NULL THEN
    RAISE EXCEPTION 'TNET_PARTITION_RANGE: p_from 不能为 NULL'
      USING ERRCODE = '22004';
  END IF;

  FOR v_parent, v_col IN
    SELECT m.tbl, m.col
      FROM (VALUES ('tnet_event_log', 'occurred_at'),
                   ('tnet_capacity_sample', 'sampled_at')) AS m(tbl, col)
  LOOP
    FOR i IN 0 .. p_months - 1 LOOP
      v_start := date_trunc('month', p_from) + make_interval(months => i);
      v_end   := v_start + interval '1 month';
      v_child := format('%s_p%s', v_parent, to_char(v_start, 'YYYYMM'));

      IF NOT EXISTS (
        SELECT 1
          FROM pg_inherits ih
          JOIN pg_class c ON c.oid = ih.inhrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE ih.inhparent = format('tnet.%I', v_parent)::regclass
           AND n.nspname = 'tnet'
           AND c.relname = v_child
      ) THEN
        EXECUTE format(
          'CREATE TABLE tnet.%I PARTITION OF tnet.%I FOR VALUES FROM (%L) TO (%L)',
          v_child, v_parent, v_start, v_end);

        partition_name := v_child;
        parent_table   := v_parent;
        range_start    := v_start;
        range_end      := v_end;
        RETURN NEXT;
      END IF;
    END LOOP;
  END LOOP;

  RETURN;
END;
$$;

COMMENT ON FUNCTION tnet.ensure_partitions(integer, timestamptz)
  IS '幂等预建 TNET 月分区；调度任务按日调用。返回本次实际新建的分区';

-- -----------------------------------------------------------------------------
-- 3. 历史分区回收（默认 dry-run，避免误删）
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tnet.drop_partitions_before(
  p_before  timestamptz,
  p_dry_run boolean DEFAULT true
)
RETURNS TABLE (partition_name text, action text)
LANGUAGE plpgsql
AS $$
DECLARE
  v_rec record;
  v_ym  text;
  v_mon timestamptz;
BEGIN
  IF p_before IS NULL THEN
    RAISE EXCEPTION 'TNET_PARTITION_RANGE: p_before 不能为 NULL'
      USING ERRCODE = '22004';
  END IF;

  FOR v_rec IN
    SELECT c.relname AS child
      FROM pg_inherits ih
      JOIN pg_class c ON c.oid = ih.inhrelid
      JOIN pg_class p ON p.oid = ih.inhparent
      JOIN pg_namespace n ON n.oid = p.relnamespace
     WHERE n.nspname = 'tnet'
       AND p.relname IN ('tnet_event_log', 'tnet_capacity_sample')
       AND c.relname ~ '_p[0-9]{6}$'
     ORDER BY c.relname
  LOOP
    v_ym  := substring(v_rec.child from '_p([0-9]{6})$');
    v_mon := to_timestamp(v_ym, 'YYYYMM');

    IF v_mon < date_trunc('month', p_before) THEN
      IF p_dry_run THEN
        partition_name := v_rec.child;
        action         := 'would_drop';
        RETURN NEXT;
      ELSE
        EXECUTE format('DROP TABLE tnet.%I', v_rec.child);
        partition_name := v_rec.child;
        action         := 'dropped';
        RETURN NEXT;
      END IF;
    END IF;
  END LOOP;

  RETURN;
END;
$$;

COMMENT ON FUNCTION tnet.drop_partitions_before(timestamptz, boolean)
  IS '回收早于 p_before 的月分区；p_dry_run=true 时只列出不删除';

-- -----------------------------------------------------------------------------
-- 4. 分区巡检视图
-- -----------------------------------------------------------------------------
CREATE OR REPLACE VIEW tnet.v_partition_inventory AS
SELECT
  parent.relname                              AS parent_table,
  child.relname                               AS partition_name,
  pg_get_expr(child.relpartbound, child.oid)  AS partition_bound,
  child.reltuples::bigint                     AS estimated_rows,
  pg_total_relation_size(child.oid)           AS total_bytes
FROM pg_inherits ih
JOIN pg_class parent     ON parent.oid = ih.inhparent
JOIN pg_class child      ON child.oid  = ih.inhrelid
JOIN pg_namespace n      ON n.oid      = parent.relnamespace
WHERE n.nspname = 'tnet';

COMMENT ON VIEW tnet.v_partition_inventory IS 'TNET 分区清单（父表、分区边界、估算行数、占用空间）';

-- -----------------------------------------------------------------------------
-- 5. 预建分区：当月 + 未来 11 个月（首次执行即落库，后续可重复调用）
-- -----------------------------------------------------------------------------
SELECT * FROM tnet.ensure_partitions(12);

COMMIT;
