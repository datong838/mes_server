-- T-X1-salary: 薪资人事 4 表导入 staging
-- 目标 schema: staging (T-X0-stage)
-- 旧键 -> UUID 映射: staging.key_map (T-X0-key-map)
-- 特性: 分片合并 / BOM 清理 / 行数与校验

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 前置: staging schema 与键映射表存在性校验
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'staging') THEN
    RAISE EXCEPTION 'staging schema 不存在，请先执行 T-X0-stage';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'staging' AND table_name = 'key_map'
  ) THEN
    RAISE EXCEPTION 'staging.key_map 不存在，请先执行 T-X0-key-map';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. 导入批次登记
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.salary_import_batch (
  batch_id      text PRIMARY KEY,
  source_file   text NOT NULL,
  shard_index   integer NOT NULL DEFAULT 0,
  shard_total   integer NOT NULL DEFAULT 1,
  row_count     bigint NOT NULL DEFAULT 0,
  checksum      text NOT NULL,
  imported_at   timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 2. 四张薪资人事 staging 表
-- ---------------------------------------------------------------------------

-- 2.1 员工主数据
CREATE TABLE IF NOT EXISTS staging.salary_employee (
  employee_id   uuid PRIMARY KEY,
  legacy_key    text NOT NULL,
  employee_no   text NOT NULL,
  full_name     text NOT NULL,
  id_card_no    text,
  department    text,
  hire_date     date,
  status        text NOT NULL DEFAULT 'active',
  batch_id      text NOT NULL,
  CONSTRAINT salary_employee_legacy_key_uk UNIQUE (legacy_key)
);

-- 2.2 薪资期间
CREATE TABLE IF NOT EXISTS staging.salary_period (
  period_id     uuid PRIMARY KEY,
  legacy_key    text NOT NULL,
  period_code   text NOT NULL,
  start_date    date NOT NULL,
  end_date      date NOT NULL,
  pay_date      date,
  batch_id      text NOT NULL,
  CONSTRAINT salary_period_legacy_key_uk UNIQUE (legacy_key),
  CONSTRAINT salary_period_range_ck CHECK (end_date >= start_date)
);

-- 2.3 薪资明细
CREATE TABLE IF NOT EXISTS staging.salary_payroll_item (
  item_id       uuid PRIMARY KEY,
  legacy_key    text NOT NULL,
  employee_id   uuid NOT NULL REFERENCES staging.salary_employee(employee_id),
  period_id     uuid NOT NULL REFERENCES staging.salary_period(period_id),
  item_code     text NOT NULL,
  amount        numeric(18,2) NOT NULL DEFAULT 0,
  currency      char(3) NOT NULL DEFAULT 'CNY',
  batch_id      text NOT NULL,
  CONSTRAINT salary_payroll_item_legacy_key_uk UNIQUE (legacy_key)
);

-- 2.4 人事异动
CREATE TABLE IF NOT EXISTS staging.salary_personnel_change (
  change_id     uuid PRIMARY KEY,
  legacy_key    text NOT NULL,
  employee_id   uuid NOT NULL REFERENCES staging.salary_employee(employee_id),
  change_type   text NOT NULL,
  effective_date date NOT NULL,
  remark        text,
  batch_id      text NOT NULL,
  CONSTRAINT salary_personnel_change_legacy_key_uk UNIQUE (legacy_key)
);

-- ---------------------------------------------------------------------------
-- 3. 分片合并视图: 同一 legacy_key 取最新批次
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW staging.salary_employee_merged AS
SELECT DISTINCT ON (e.legacy_key)
       e.employee_id, e.legacy_key, e.employee_no, e.full_name, e.id_card_no,
       e.department, e.hire_date, e.status, e.batch_id
FROM staging.salary_employee e
ORDER BY e.legacy_key, e.batch_id DESC;

CREATE OR REPLACE VIEW staging.salary_period_merged AS
SELECT DISTINCT ON (p.legacy_key)
       p.period_id, p.legacy_key, p.period_code, p.start_date, p.end_date,
       p.pay_date, p.batch_id
FROM staging.salary_period p
ORDER BY p.legacy_key, p.batch_id DESC;

CREATE OR REPLACE VIEW staging.salary_payroll_item_merged AS
SELECT DISTINCT ON (i.legacy_key)
       i.item_id, i.legacy_key, i.employee_id, i.period_id, i.item_code,
       i.amount, i.currency, i.batch_id
FROM staging.salary_payroll_item i
ORDER BY i.legacy_key, i.batch_id DESC;

CREATE OR REPLACE VIEW staging.salary_personnel_change_merged AS
SELECT DISTINCT ON (c.legacy_key)
       c.change_id, c.legacy_key, c.employee_id, c.change_type,
       c.effective_date, c.remark, c.batch_id
FROM staging.salary_personnel_change c
ORDER BY c.legacy_key, c.batch_id DESC;

-- ---------------------------------------------------------------------------
-- 4. BOM 清理函数: 去掉 UTF-8 BOM 与首尾空白
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION staging.strip_bom(input text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT btrim(regexp_replace(coalesce(input, ''), '^\uFEFF', ''));
$$;

-- ---------------------------------------------------------------------------
-- 5. 行数校验函数: 与 manifest 中 row_count 比对
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION staging.assert_salary_row_count(
  p_batch_id text,
  p_expected bigint
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_actual bigint;
BEGIN
  SELECT count(*) INTO v_actual
  FROM staging.salary_import_batch b
  WHERE b.batch_id = p_batch_id;

  IF v_actual = 0 THEN
    RAISE EXCEPTION '批次 % 未登记', p_batch_id;
  END IF;

  SELECT (b.row_count) INTO v_actual
  FROM staging.salary_import_batch b
  WHERE b.batch_id = p_batch_id;

  IF v_actual <> p_expected THEN
    RAISE EXCEPTION '批次 % 行数不一致: manifest=% actual=%',
      p_batch_id, p_expected, v_actual;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 6. 幂等导入: 同 batch_id 重复提交直接跳过
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION staging.upsert_salary_batch(
  p_batch_id text,
  p_source_file text,
  p_shard_index integer,
  p_shard_total integer,
  p_row_count bigint,
  p_checksum text
) RETURNS boolean
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO staging.salary_import_batch
    (batch_id, source_file, shard_index, shard_total, row_count, checksum)
  VALUES
    (p_batch_id, p_source_file, p_shard_index, p_shard_total, p_row_count, p_checksum)
  ON CONFLICT (batch_id) DO NOTHING;

  RETURN FOUND;
END $$;

COMMIT;
