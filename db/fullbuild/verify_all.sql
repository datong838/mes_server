-- =============================================================================
-- T-G2-fullbuild · TNET · db 域 · 全量自检
-- -----------------------------------------------------------------------------
-- 用途：full.ddl + partition.sql + rls.sql 落库后的结构与不变量校验，
--       供 verify_counts.sql / CI 高速验收直接调用。
-- 约定：tnet.verify_all() 返回 (check_name, status, detail)；
--       末尾 DO 块在存在非 PASS 项时抛 TNET_VERIFY_FAILED，脚本非零退出。
-- 幂等：CREATE OR REPLACE FUNCTION，可重复执行。
-- =============================================================================

SET client_min_messages = warning;
SET TIME ZONE 'UTC';

BEGIN;

CREATE OR REPLACE FUNCTION tnet.verify_all()
RETURNS TABLE (check_name text, status text, detail text)
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_expected      text[] := ARRAY[
    'tnet_node', 'tnet_link', 'tnet_event_log', 'tnet_capacity_sample',
    'tnet_outbox', 'tnet_idempotency', 'tnet_api_contract', 'tnet_schema_version'
  ];
  v_tenant_tables text[] := ARRAY[
    'tnet_node', 'tnet_link', 'tnet_event_log',
    'tnet_capacity_sample', 'tnet_outbox', 'tnet_idempotency'
  ];
  v_missing text[];
  v_cnt     integer;
  v_total   integer;
BEGIN
  v_total := array_length(v_expected, 1);

  -- 01 表存在性 -------------------------------------------------------------
  SELECT array_agg(u.tbl) INTO v_missing
    FROM unnest(v_expected) AS u(tbl)
   WHERE NOT EXISTS (
           SELECT 1
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'tnet'
              AND c.relname = u.tbl
              AND c.relkind IN ('r', 'p'));
  check_name := '01_tables_present';
  IF v_missing IS NULL THEN
    status := 'PASS';
    detail := format('%s/%s 张表就绪', v_total, v_total);
  ELSE
    status := 'FAIL';
    detail := '缺少表: ' || array_to_string(v_missing, ', ');
  END IF;
  RETURN NEXT;

  -- 02 租户列 ---------------------------------------------------------------
  SELECT array_agg(u.tbl) INTO v_missing
    FROM unnest(v_tenant_tables) AS u(tbl)
   WHERE NOT EXISTS (
           SELECT 1
             FROM pg_attribute a
             JOIN pg_class c ON c.oid = a.attrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'tnet'
              AND c.relname = u.tbl
              AND a.attname = 'tenant_id'
              AND NOT a.attisdropped
              AND a.atttypid = 'uuid'::regtype
              AND a.attnotnull);
  check_name := '02_tenant_id_column';
  IF v_missing IS NULL THEN
    status := 'PASS';
    detail := '6/6 张业务表 tenant_id uuid NOT NULL';
  ELSE
    status := 'FAIL';
    detail := '缺少 tenant_id 列: ' || array_to_string(v_missing, ', ');
  END IF;
  RETURN NEXT;

  -- 03 RLS 已启用 -----------------------------------------------------------
  SELECT count(*) INTO v_cnt
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'tnet'
     AND c.relname = ANY (v_expected)
     AND c.relrowsecurity;
  check_name := '03_rls_enabled';
  IF v_cnt = v_total THEN
    status := 'PASS';
    detail := format('%s/%s 张表已启用 RLS', v_cnt, v_total);
  ELSE
    status := 'FAIL';
    detail := format('仅 %s/%s 张表启用 RLS', v_cnt, v_total);
  END IF;
  RETURN NEXT;

  -- 04 策略存在 -------------------------------------------------------------
  SELECT array_agg(u.tbl) INTO v_missing
    FROM unnest(v_expected) AS u(tbl)
   WHERE NOT EXISTS (
           SELECT 1 FROM pg_policies p
            WHERE p.schemaname = 'tnet' AND p.tablename = u.tbl);
  check_name := '04_rls_policies';
  IF v_missing IS NULL THEN
    status := 'PASS';
    detail := '每张表至少 1 条策略';
  ELSE
    status := 'FAIL';
    detail := '缺少策略的表: ' || array_to_string(v_missing, ', ');
  END IF;
  RETURN NEXT;

  -- 05 分区父表 -------------------------------------------------------------
  SELECT count(*) INTO v_cnt
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'tnet'
     AND c.relname IN ('tnet_event_log', 'tnet_capacity_sample')
     AND c.relkind = 'p';
  check_name := '05_partition_parents';
  IF v_cnt = 2 THEN
    status := 'PASS';
    detail := '2/2 张分区父表存在';
  ELSE
    status := 'FAIL';
    detail := format('分区父表数量=%s（期望 2）', v_cnt);
  END IF;
  RETURN NEXT;

  -- 06 子分区 ---------------------------------------------------------------
  SELECT count(*) INTO v_cnt
    FROM pg_inherits ih
    JOIN pg_class p ON p.oid = ih.inhparent
    JOIN pg_namespace n ON n.oid = p.relnamespace
   WHERE n.nspname = 'tnet'
     AND p.relname IN ('tnet_event_log', 'tnet_capacity_sample');
  check_name := '06_partitions_created';
  IF v_cnt >= 4 THEN
    status := 'PASS';
    detail := format('子分区数量=%s（含默认分区）', v_cnt);
  ELSE
    status := 'FAIL';
    detail := format('子分区数量=%s，应执行 partition.sql', v_cnt);
  END IF;
  RETURN NEXT;

  -- 07 默认分区 -------------------------------------------------------------
  SELECT count(*) INTO v_cnt
    FROM pg_inherits ih
    JOIN pg_class c ON c.oid = ih.inhrelid
    JOIN pg_class p ON p.oid = ih.inhparent
    JOIN pg_namespace n ON n.oid = p.relnamespace
   WHERE n.nspname = 'tnet'
     AND c.relname IN ('tnet_event_log_default', 'tnet_capacity_sample_default');
  check_name := '07_default_partitions';
  IF v_cnt = 2 THEN
    status := 'PASS';
    detail := '2/2 张兜底默认分区存在';
  ELSE
    status := 'FAIL';
    detail := format('默认分区数量=%s（期望 2）', v_cnt);
  END IF;
  RETURN NEXT;

  -- 08 幂等唯一约束 ---------------------------------------------------------
  SELECT count(*) INTO v_cnt
    FROM pg_constraint k
    JOIN pg_class c ON c.oid = k.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'tnet'
     AND c.relname = 'tnet_idempotency'
     AND k.contype = 'u'
     AND k.conname = 'tnet_idempotency_uq';
  check_name := '08_idempotency_unique';
  IF v_cnt = 1 THEN
    status := 'PASS';
    detail := '唯一约束 tnet_idempotency_uq(tenant_id, api_id, idem_key) 就绪';
  ELSE
    status := 'FAIL';
    detail := '缺少幂等唯一约束 tnet_idempotency_uq';
  END IF;
  RETURN NEXT;

  -- 09 版本账本 -------------------------------------------------------------
  SELECT count(*) INTO v_cnt
    FROM tnet.tnet_schema_version
   WHERE version = 161 AND baseline = 161;
  check_name := '09_baseline_version';
  IF v_cnt >= 1 THEN
    status := 'PASS';
    detail := 'baseline=161 版本记录就绪';
  ELSE
    status := 'FAIL';
    detail := 'tnet_schema_version 缺少 baseline=161 记录';
  END IF;
  RETURN NEXT;

  -- 10 契约指纹列（T-S2 依赖） ----------------------------------------------
  SELECT count(*) INTO v_cnt
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'tnet'
     AND c.relname = 'tnet_api_contract'
     AND NOT a.attisdropped
     AND a.attname IN ('api_id', 'schema_path', 'schema_sha256');
  check_name := '10_contract_columns';
  IF v_cnt = 3 THEN
    status := 'PASS';
    detail := 'api_id / schema_path / schema_sha256 三列就绪';
  ELSE
    status := 'FAIL';
    detail := format('契约镜像列命中=%s（期望 3）', v_cnt);
  END IF;
  RETURN NEXT;

  -- 11 updated_at 触发器 ----------------------------------------------------
  SELECT count(*) INTO v_cnt
    FROM pg_trigger tg
    JOIN pg_class c ON c.oid = tg.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'tnet'
     AND NOT tg.tgisinternal
     AND tg.tgname LIKE '%touch_updated_at';
  check_name := '11_updated_at_triggers';
  IF v_cnt >= 4 THEN
    status := 'PASS';
    detail := format('触发器数量=%s', v_cnt);
  ELSE
    status := 'FAIL';
    detail := format('触发器数量=%s（期望 >= 4）', v_cnt);
  END IF;
  RETURN NEXT;

  -- 12 分区 / RLS 辅助函数 --------------------------------------------------
  SELECT count(*) INTO v_cnt
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'tnet'
     AND p.proname IN ('ensure_partitions', 'drop_partitions_before',
                       'current_tenant_id', 'require_tenant_id', 'rls_bypass');
  check_name := '12_helper_functions';
  IF v_cnt = 5 THEN
    status := 'PASS';
    detail := '5/5 个维护函数就绪';
  ELSE
    status := 'FAIL';
    detail := format('维护函数命中=%s（期望 5）', v_cnt);
  END IF;
  RETURN NEXT;

  RETURN;
END;
$$;

COMMENT ON FUNCTION tnet.verify_all()
  IS 'TNET 全量自检：表/列/RLS/分区/幂等约束/版本账本/契约指纹/触发器/维护函数';

-- -----------------------------------------------------------------------------
-- 汇总判定：任一 FAIL 直接抛错，psql 退出码非 0
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_failed text;
BEGIN
  SELECT string_agg(format('%s(%s)', check_name, detail), ' | ') INTO v_failed
    FROM tnet.verify_all()
   WHERE status <> 'PASS';

  IF v_failed IS NOT NULL THEN
    RAISE EXCEPTION 'TNET_VERIFY_FAILED: %', v_failed
      USING ERRCODE = 'P0001';
  END IF;

  RAISE NOTICE 'VERIFY-PASS: TNET db fullbuild 全部校验通过';
END;
$$;

COMMIT;

-- -----------------------------------------------------------------------------
-- 明细输出（供 verify_counts.sql / 人工巡检阅读）
-- -----------------------------------------------------------------------------
SELECT * FROM tnet.verify_all() ORDER BY check_name;

SELECT parent_table, partition_name, partition_bound
  FROM tnet.v_partition_inventory
 ORDER BY parent_table, partition_name;
