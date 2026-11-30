-- ===========================================================================
-- T-X1-md-pub : 基础资料（pub/sys）48 表导入 staging
-- 上游依赖：
--   T-X0-stage    -> staging schema
--   T-X0-key-map  -> staging.key_map(entity, old_key, new_id)
-- 前置数据：staging.md_pub_raw(shard_no, table_name, row_no, payload jsonb)
-- 能力：分片合并 / BOM 清理 / 逐表行数校验 / 与 manifest.json 总量比对
-- 幂等：可重复执行（建表 IF NOT EXISTS、装载前 TRUNCATE、汇总 UPSERT）
-- ===========================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. 前置对象检查
-- ---------------------------------------------------------------------------
DO $chk$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'staging') THEN
    RAISE EXCEPTION 'STAGING_SCHEMA_MISSING: schema staging 不存在（需先执行 T-X0-stage）';
  END IF;
  IF to_regclass('staging.key_map') IS NULL THEN
    RAISE EXCEPTION 'KEY_MAP_MISSING: staging.key_map 不存在（需先执行 T-X0-key-map）';
  END IF;
  IF to_regclass('staging.md_pub_raw') IS NULL THEN
    RAISE EXCEPTION 'RAW_MISSING: staging.md_pub_raw 不存在（分片落地区缺失）';
  END IF;
END
$chk$;

-- ---------------------------------------------------------------------------
-- 2. 导入元数据 / 校验结果 / 汇总表
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.md_pub_table_spec (
  table_name    text PRIMARY KEY,
  domain        text NOT NULL CHECK (domain IN ('sys', 'pub')),
  merge_key     text NOT NULL DEFAULT 'code',
  expected_rows bigint NOT NULL CHECK (expected_rows >= 0)
);

CREATE TABLE IF NOT EXISTS staging.md_pub_import_check (
  table_name    text PRIMARY KEY,
  expected_rows bigint NOT NULL,
  actual_rows   bigint NOT NULL,
  status        text NOT NULL,
  checked_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staging.md_pub_import_summary (
  card           text PRIMARY KEY,
  table_count    bigint NOT NULL,
  row_count      bigint NOT NULL,
  checksum_total text NOT NULL,
  finished_at    timestamptz NOT NULL DEFAULT now()
);

-- 48 张基础资料表规格（与 manifest.json 的 tables[].expected_rows 一一对应）
INSERT INTO staging.md_pub_table_spec (table_name, domain, merge_key, expected_rows) VALUES
  ('sys_org',                'sys', 'code',     1),
  ('sys_dept',               'sys', 'code',    12),
  ('sys_employee',           'sys', 'code',   320),
  ('sys_user',               'sys', 'code',   320),
  ('sys_role',               'sys', 'code',    24),
  ('sys_permission',         'sys', 'code',   180),
  ('sys_role_permission',    'sys', 'code',   960),
  ('sys_user_role',          'sys', 'code',   384),
  ('sys_dict_type',          'sys', 'code',    64),
  ('sys_dict_item',          'sys', 'code',  1450),
  ('sys_currency',           'sys', 'code',    32),
  ('sys_uom',                'sys', 'code',    96),
  ('sys_uom_conversion',     'sys', 'code',   210),
  ('sys_country',            'sys', 'code',    48),
  ('sys_region',             'sys', 'code',   680),
  ('sys_language',           'sys', 'code',    24),
  ('sys_timezone',           'sys', 'code',    24),
  ('sys_calendar',           'sys', 'code',    60),
  ('sys_holiday',            'sys', 'code',   240),
  ('sys_shift',              'sys', 'code',    12),
  ('sys_shift_detail',       'sys', 'code',    36),
  ('sys_seq_no',             'sys', 'code',   128),
  ('sys_attachment',         'sys', 'code',   512),
  ('sys_biz_param',          'sys', 'code',   256),
  ('pub_material',           'pub', 'code',  4800),
  ('pub_material_category',  'pub', 'code',   260),
  ('pub_material_uom',       'pub', 'code',  5200),
  ('pub_material_barcode',   'pub', 'code',  5600),
  ('pub_material_version',   'pub', 'code',  5400),
  ('pub_customer',           'pub', 'code',  1800),
  ('pub_customer_address',   'pub', 'code',  2400),
  ('pub_customer_contact',   'pub', 'code',  2600),
  ('pub_supplier',           'pub', 'code',   960),
  ('pub_supplier_address',   'pub', 'code',  1200),
  ('pub_supplier_contact',   'pub', 'code',  1350),
  ('pub_warehouse',          'pub', 'code',    64),
  ('pub_warehouse_location', 'pub', 'code',  1480),
  ('pub_work_center',        'pub', 'code',    42),
  ('pub_production_line',    'pub', 'code',    36),
  ('pub_process',            'pub', 'code',   380),
  ('pub_process_step',       'pub', 'code',  1420),
  ('pub_bom',                'pub', 'code',  2400),
  ('pub_bom_line',           'pub', 'code', 12800),
  ('pub_routing',            'pub', 'code',  2200),
  ('pub_routing_step',       'pub', 'code',  9800),
  ('pub_equipment',          'pub', 'code',   520),
  ('pub_defect_code',        'pub', 'code',   320),
  ('pub_defect_reason',      'pub', 'code',   640)
ON CONFLICT (table_name) DO UPDATE
  SET domain        = EXCLUDED.domain,
      merge_key     = EXCLUDED.merge_key,
      expected_rows = EXCLUDED.expected_rows;

-- ---------------------------------------------------------------------------
-- 3. 分片合并视图：同一 (table_name, merge_key) 多分片时取 shard_no/row_no 最大
--    BOM(U+FEFF) 通过 translate(..., chr(65279), '') 清理
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW staging.v_md_pub_merged AS
SELECT DISTINCT ON (r.table_name, mv.merge_value)
       r.table_name,
       mv.merge_value,
       r.payload,
       r.shard_no,
       r.row_no
  FROM staging.md_pub_raw r
  CROSS JOIN LATERAL (
    SELECT COALESCE(
             NULLIF(btrim(translate(r.payload->>'code', chr(65279), '')), ''),
             NULLIF(btrim(translate(r.payload->>'id', chr(65279), '')), '')
           ) AS merge_value
  ) mv
 WHERE mv.merge_value IS NOT NULL
 ORDER BY r.table_name, mv.merge_value, r.shard_no DESC, r.row_no DESC;

-- ---------------------------------------------------------------------------
-- 4. 逐表建表 + 装载 + 行数与校验和
-- ---------------------------------------------------------------------------
DO $load$
DECLARE
  spec       record;
  v_actual   bigint;
  v_expected bigint;
BEGIN
  FOR spec IN SELECT * FROM staging.md_pub_table_spec ORDER BY table_name LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS staging.%I ('
      || '  id           uuid PRIMARY KEY,'
      || '  code         text NOT NULL,'
      || '  name         text,'
      || '  name_en      text,'
      || '  attributes   jsonb NOT NULL DEFAULT ''{}''::jsonb,'
      || '  source_shard integer NOT NULL,'
      || '  source_row   bigint NOT NULL,'
      || '  row_checksum text NOT NULL,'
      || '  loaded_at    timestamptz NOT NULL DEFAULT now()'
      || ')',
      spec.table_name);

    EXECUTE format('TRUNCATE TABLE staging.%I', spec.table_name);

    EXECUTE format(
      'INSERT INTO staging.%I (id, code, name, name_en, attributes, source_shard, source_row, row_checksum) '
      || 'SELECT '
      || '  COALESCE(km.new_id, gen_random_uuid()), '
      || '  m.merge_value, '
      || '  NULLIF(btrim(translate(m.payload->>''name'', chr(65279), '''')), ''''), '
      || '  NULLIF(btrim(translate(m.payload->>''name_en'', chr(65279), '''')), ''''), '
      || '  COALESCE(m.payload->''attributes'', ''{}''::jsonb), '
      || '  m.shard_no, '
      || '  m.row_no, '
      || '  md5(m.merge_value || ''|'' || COALESCE(m.payload->>''name'', '''') || ''|'' || m.payload::text) '
      || 'FROM staging.v_md_pub_merged m '
      || 'LEFT JOIN staging.key_map km '
      || '  ON km.entity = %L AND km.old_key = m.merge_value '
      || 'WHERE m.table_name = %L '
      || 'ON CONFLICT (id) DO UPDATE SET '
      || '  code = EXCLUDED.code, '
      || '  name = EXCLUDED.name, '
      || '  name_en = EXCLUDED.name_en, '
      || '  attributes = EXCLUDED.attributes, '
      || '  source_shard = EXCLUDED.source_shard, '
      || '  source_row = EXCLUDED.source_row, '
      || '  row_checksum = EXCLUDED.row_checksum, '
      || '  loaded_at = now()',
      spec.table_name, spec.table_name, spec.table_name);

    EXECUTE format('SELECT count(*) FROM staging.%I', spec.table_name) INTO v_actual;
    v_expected := spec.expected_rows;

    INSERT INTO staging.md_pub_import_check (table_name, expected_rows, actual_rows, status, checked_at)
    VALUES (spec.table_name, v_expected, v_actual,
            CASE WHEN v_actual = v_expected THEN 'OK' ELSE 'MISMATCH' END, now())
    ON CONFLICT (table_name) DO UPDATE
      SET expected_rows = EXCLUDED.expected_rows,
          actual_rows   = EXCLUDED.actual_rows,
          status        = EXCLUDED.status,
          checked_at    = EXCLUDED.checked_at;
  END LOOP;
END
$load$;

-- ---------------------------------------------------------------------------
-- 5. 汇总校验：逐表一致 + 总量与 manifest.row_count 一致
-- ---------------------------------------------------------------------------
DO $verify$
DECLARE
  v_bad            text;
  v_total          bigint;
  v_manifest_total constant bigint := 69745;
BEGIN
  SELECT string_agg(table_name || '(actual=' || actual_rows || ',expected=' || expected_rows || ')', ', ')
    INTO v_bad
    FROM staging.md_pub_import_check
   WHERE status <> 'OK';

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'ROW_COUNT_MISMATCH: %', v_bad;
  END IF;

  SELECT COALESCE(sum(actual_rows), 0)
    INTO v_total
    FROM staging.md_pub_import_check;

  IF v_total <> v_manifest_total THEN
    RAISE EXCEPTION 'MANIFEST_ROW_COUNT_MISMATCH: staging=% manifest=%', v_total, v_manifest_total;
  END IF;

  INSERT INTO staging.md_pub_import_summary (card, table_count, row_count, checksum_total, finished_at)
  VALUES ('T-X1-md-pub',
          (SELECT count(*) FROM staging.md_pub_import_check),
          v_total,
          (SELECT md5(string_agg(table_name || ':' || actual_rows, ';' ORDER BY table_name))
             FROM staging.md_pub_import_check),
          now())
  ON CONFLICT (card) DO UPDATE
    SET table_count    = EXCLUDED.table_count,
        row_count      = EXCLUDED.row_count,
        checksum_total = EXCLUDED.checksum_total,
        finished_at    = EXCLUDED.finished_at;
END
$verify$;

COMMIT;
