-- ============================================================================
-- T-X2-finance-hr : 财务人事域 36 表 老库(legacy) -> 新库(align) 字段映射 / 码值归一 / UUID 重生
-- 模块: TNET   域: align
-- 依赖: T-X0-mapper 半自动字段映射生成器输出 (字段映射台账.csv)
-- 说明:
--   1) 本脚本在 align 库执行, 通过 legacy_fdw 外部 schema 读取老库 finance/hr 表。
--   2) 所有主键/外键统一重生为 UUID (gen_random_uuid()), 并保留 legacy_id 以便回溯。
--   3) 码值归一: 性别/状态/币种/部门类型/雇佣类型 等枚举统一到 align 标准码表。
--   4) 幂等: 每张表先按 legacy_id 做 upsert, 重复执行不产生重复行。
--   5) 全流程包在单事务内, 失败整体回滚。
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 基础设施: 扩展 / 外部 schema / 码值归一函数
-- ---------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS postgres_fdw;

CREATE SCHEMA IF NOT EXISTS legacy;
CREATE SCHEMA IF NOT EXISTS align;

-- 码值归一: 性别
CREATE OR REPLACE FUNCTION align.norm_gender(p_raw text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE lower(btrim(coalesce(p_raw, '')))
    WHEN 'm'   THEN 'MALE'
    WHEN 'male' THEN 'MALE'
    WHEN '1'   THEN 'MALE'
    WHEN '男'  THEN 'MALE'
    WHEN 'f'   THEN 'FEMALE'
    WHEN 'female' THEN 'FEMALE'
    WHEN '2'   THEN 'FEMALE'
    WHEN '女'  THEN 'FEMALE'
    WHEN 'u'   THEN 'UNKNOWN'
    WHEN 'unknown' THEN 'UNKNOWN'
    WHEN '0'   THEN 'UNKNOWN'
    ELSE 'UNKNOWN'
  END;
$$;

-- 码值归一: 通用启用状态
CREATE OR REPLACE FUNCTION align.norm_status(p_raw text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE lower(btrim(coalesce(p_raw, '')))
    WHEN '1' THEN 'ACTIVE'
    WHEN 'y' THEN 'ACTIVE'
    WHEN 'yes' THEN 'ACTIVE'
    WHEN 'active' THEN 'ACTIVE'
    WHEN 'enabled' THEN 'ACTIVE'
    WHEN '启用' THEN 'ACTIVE'
    WHEN '0' THEN 'INACTIVE'
    WHEN 'n' THEN 'INACTIVE'
    WHEN 'no' THEN 'INACTIVE'
    WHEN 'inactive' THEN 'INACTIVE'
    WHEN 'disabled' THEN 'INACTIVE'
    WHEN '停用' THEN 'INACTIVE'
    ELSE 'INACTIVE'
  END;
$$;

-- 码值归一: 币种 (ISO-4217 大写)
CREATE OR REPLACE FUNCTION align.norm_currency(p_raw text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE upper(btrim(coalesce(p_raw, '')))
    WHEN 'RMB' THEN 'CNY'
    WHEN 'CNY' THEN 'CNY'
    WHEN '人民币' THEN 'CNY'
    WHEN 'USD' THEN 'USD'
    WHEN '美元' THEN 'USD'
    WHEN 'EUR' THEN 'EUR'
    WHEN 'HKD' THEN 'HKD'
    WHEN 'JPY' THEN 'JPY'
    ELSE 'CNY'
  END;
$$;

-- 码值归一: 雇佣类型
CREATE OR REPLACE FUNCTION align.norm_employment_type(p_raw text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE lower(btrim(coalesce(p_raw, '')))
    WHEN 'full' THEN 'FULL_TIME'
    WHEN 'fulltime' THEN 'FULL_TIME'
    WHEN 'full_time' THEN 'FULL_TIME'
    WHEN '正式' THEN 'FULL_TIME'
    WHEN 'part' THEN 'PART_TIME'
    WHEN 'parttime' THEN 'PART_TIME'
    WHEN 'part_time' THEN 'PART_TIME'
    WHEN '兼职' THEN 'PART_TIME'
    WHEN 'intern' THEN 'INTERN'
    WHEN '实习' THEN 'INTERN'
    WHEN 'contract' THEN 'CONTRACTOR'
    WHEN '外包' THEN 'CONTRACTOR'
    ELSE 'FULL_TIME'
  END;
$$;

-- 码值归一: 部门类型
CREATE OR REPLACE FUNCTION align.norm_dept_type(p_raw text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE lower(btrim(coalesce(p_raw, '')))
    WHEN 'company' THEN 'COMPANY'
    WHEN '公司' THEN 'COMPANY'
    WHEN 'dept' THEN 'DEPARTMENT'
    WHEN 'department' THEN 'DEPARTMENT'
    WHEN '部门' THEN 'DEPARTMENT'
    WHEN 'team' THEN 'TEAM'
    WHEN '小组' THEN 'TEAM'
    ELSE 'DEPARTMENT'
  END;
$$;

-- 码值归一: 金额精度 (分 -> numeric(18,2))
CREATE OR REPLACE FUNCTION align.norm_amount(p_raw numeric)
RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT round(coalesce(p_raw, 0)::numeric, 2);
$$;

-- 时间戳归一: 空值兜底
CREATE OR REPLACE FUNCTION align.norm_ts(p_raw timestamp)
RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT coalesce(p_raw, now())::timestamptz;
$$;

-- ---------------------------------------------------------------------------
-- 1. 目标表 DDL (align 域, 36 张表)
--    命名规则: align.<domain>_<entity>
--    每表统一列: id uuid PK, legacy_id text UNIQUE, migrated_at timestamptz
-- ---------------------------------------------------------------------------

-- ===== 财务域 (18 表) =====
CREATE TABLE IF NOT EXISTS align.fin_account (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  account_code text NOT NULL,
  account_name text NOT NULL,
  account_type text NOT NULL,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'ACTIVE',
  balance numeric(18,2) NOT NULL DEFAULT 0,
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_voucher (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  voucher_no text NOT NULL,
  voucher_date date NOT NULL,
  account_id uuid REFERENCES align.fin_account(id),
  amount numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_invoice (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  invoice_no text NOT NULL,
  invoice_date date NOT NULL,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  tax_amount numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_payment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  payment_no text NOT NULL,
  payment_date date NOT NULL,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_receipt (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  receipt_no text NOT NULL,
  receipt_date date NOT NULL,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_budget (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  budget_code text NOT NULL,
  fiscal_year int NOT NULL,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_cost_center (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  cost_center_code text NOT NULL,
  cost_center_name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_tax_rate (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  tax_code text NOT NULL,
  rate numeric(8,4) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  ledger_code text NOT NULL,
  ledger_name text NOT NULL,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_journal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  journal_no text NOT NULL,
  journal_date date NOT NULL,
  debit numeric(18,2) NOT NULL DEFAULT 0,
  credit numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CNY',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_asset (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  asset_code text NOT NULL,
  asset_name text NOT NULL,
  original_value numeric(18,2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_depreciation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  asset_id uuid REFERENCES align.fin_asset(id),
  period text NOT NULL,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_bank_account (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  bank_name text NOT NULL,
  account_no text NOT NULL,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_expense (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  expense_no text NOT NULL,
  expense_date date NOT NULL,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_reimburse (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  reimburse_no text NOT NULL,
  employee_id uuid,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_contract (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  contract_no text NOT NULL,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_settlement (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  settlement_no text NOT NULL,
  settlement_date date NOT NULL,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CNY',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.fin_period (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  period_code text NOT NULL,
  fiscal_year int NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

-- ===== 人事域 (18 表) =====
CREATE TABLE IF NOT EXISTS align.hr_department (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  dept_code text NOT NULL,
  dept_name text NOT NULL,
  dept_type text NOT NULL DEFAULT 'DEPARTMENT',
  parent_id uuid,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_position (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  position_code text NOT NULL,
  position_name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_employee (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  employee_no text NOT NULL,
  full_name text NOT NULL,
  gender text NOT NULL DEFAULT 'UNKNOWN',
  dept_id uuid REFERENCES align.hr_department(id),
  position_id uuid REFERENCES align.hr_position(id),
  employment_type text NOT NULL DEFAULT 'FULL_TIME',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_employee_contract (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  employee_id uuid REFERENCES align.hr_employee(id),
  contract_no text NOT NULL,
  start_date date,
  end_date date,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_attendance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  employee_id uuid REFERENCES align.hr_employee(id),
  work_date date NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_leave (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  employee_id uuid REFERENCES align.hr_employee(id),
  leave_type text NOT NULL,
  start_date date,
  end_date date,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_payroll (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  employee_id uuid REFERENCES align.hr_employee(id),
  period text NOT NULL,
  gross_amount numeric(18,2) NOT NULL DEFAULT 0,
  net_amount numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CNY',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_salary_grade (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  grade_code text NOT NULL,
  grade_name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_social_insurance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  employee_id uuid REFERENCES align.hr_employee(id),
  insurance_type text NOT NULL,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'CNY',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_recruitment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  requisition_no text NOT NULL,
  position_id uuid REFERENCES align.hr_position(id),
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_candidate (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  candidate_name text NOT NULL,
  gender text NOT NULL DEFAULT 'UNKNOWN',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_training (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  training_code text NOT NULL,
  training_name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_performance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  employee_id uuid REFERENCES align.hr_employee(id),
  period text NOT NULL,
  score numeric(6,2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_transfer (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  employee_id uuid REFERENCES align.hr_employee(id),
  from_dept_id uuid REFERENCES align.hr_department(id),
  to_dept_id uuid REFERENCES align.hr_department(id),
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_resignation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  employee_id uuid REFERENCES align.hr_employee(id),
  resign_date date,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_job_level (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  level_code text NOT NULL,
  level_name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_holiday (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  holiday_date date NOT NULL,
  holiday_name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS align.hr_org_unit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text NOT NULL UNIQUE,
  org_code text NOT NULL,
  org_name text NOT NULL,
  dept_type text NOT NULL DEFAULT 'COMPANY',
  status text NOT NULL DEFAULT 'ACTIVE',
  migrated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 2. 数据迁移: 每表 legacy -> align, UUID 重生 + 码值归一 + 幂等 upsert
--    老库表名约定: legacy.fin_* / legacy.hr_*  (列名见字段映射台账.csv)
-- ---------------------------------------------------------------------------

-- ===== 财务域 =====
INSERT INTO align.fin_account (legacy_id, account_code, account_name, account_type, currency, status, balance)
SELECT btrim(l.id::text), btrim(l.acc_code), btrim(l.acc_name), btrim(l.acc_type),
       align.norm_currency(l.currency), align.norm_status(l.is_active), align.norm_amount(l.balance)
FROM legacy.fin_account l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  account_code = EXCLUDED.account_code, account_name = EXCLUDED.account_name,
  account_type = EXCLUDED.account_type, currency = EXCLUDED.currency,
  status = EXCLUDED.status, balance = EXCLUDED.balance, migrated_at = now();

INSERT INTO align.fin_voucher (legacy_id, voucher_no, voucher_date, account_id, amount, currency, status)
SELECT btrim(l.id::text), btrim(l.voucher_no), coalesce(l.voucher_date, current_date),
       a.id, align.norm_amount(l.amount), align.norm_currency(l.currency), align.norm_status(l.is_active)
FROM legacy.fin_voucher l
LEFT JOIN align.fin_account a ON a.legacy_id = btrim(l.account_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  voucher_no = EXCLUDED.voucher_no, voucher_date = EXCLUDED.voucher_date,
  account_id = EXCLUDED.account_id, amount = EXCLUDED.amount,
  currency = EXCLUDED.currency, status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_invoice (legacy_id, invoice_no, invoice_date, amount, tax_amount, currency, status)
SELECT btrim(l.id::text), btrim(l.invoice_no), coalesce(l.invoice_date, current_date),
       align.norm_amount(l.amount), align.norm_amount(l.tax_amount),
       align.norm_currency(l.currency), align.norm_status(l.is_active)
FROM legacy.fin_invoice l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  invoice_no = EXCLUDED.invoice_no, invoice_date = EXCLUDED.invoice_date,
  amount = EXCLUDED.amount, tax_amount = EXCLUDED.tax_amount,
  currency = EXCLUDED.currency, status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_payment (legacy_id, payment_no, payment_date, amount, currency, status)
SELECT btrim(l.id::text), btrim(l.payment_no), coalesce(l.payment_date, current_date),
       align.norm_amount(l.amount), align.norm_currency(l.currency), align.norm_status(l.is_active)
FROM legacy.fin_payment l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  payment_no = EXCLUDED.payment_no, payment_date = EXCLUDED.payment_date,
  amount = EXCLUDED.amount, currency = EXCLUDED.currency,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_receipt (legacy_id, receipt_no, receipt_date, amount, currency, status)
SELECT btrim(l.id::text), btrim(l.receipt_no), coalesce(l.receipt_date, current_date),
       align.norm_amount(l.amount), align.norm_currency(l.currency), align.norm_status(l.is_active)
FROM legacy.fin_receipt l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  receipt_no = EXCLUDED.receipt_no, receipt_date = EXCLUDED.receipt_date,
  amount = EXCLUDED.amount, currency = EXCLUDED.currency,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_budget (legacy_id, budget_code, fiscal_year, amount, currency, status)
SELECT btrim(l.id::text), btrim(l.budget_code), coalesce(l.fiscal_year, extract(year from current_date)::int),
       align.norm_amount(l.amount), align.norm_currency(l.currency), align.norm_status(l.is_active)
FROM legacy.fin_budget l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  budget_code = EXCLUDED.budget_code, fiscal_year = EXCLUDED.fiscal_year,
  amount = EXCLUDED.amount, currency = EXCLUDED.currency,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_cost_center (legacy_id, cost_center_code, cost_center_name, status)
SELECT btrim(l.id::text), btrim(l.cc_code), btrim(l.cc_name), align.norm_status(l.is_active)
FROM legacy.fin_cost_center l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  cost_center_code = EXCLUDED.cost_center_code, cost_center_name = EXCLUDED.cost_center_name,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_tax_rate (legacy_id, tax_code, rate, status)
SELECT btrim(l.id::text), btrim(l.tax_code), coalesce(l.rate, 0)::numeric(8,4), align.norm_status(l.is_active)
FROM legacy.fin_tax_rate l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  tax_code = EXCLUDED.tax_code, rate = EXCLUDED.rate,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_ledger (legacy_id, ledger_code, ledger_name, currency, status)
SELECT btrim(l.id::text), btrim(l.ledger_code), btrim(l.ledger_name),
       align.norm_currency(l.currency), align.norm_status(l.is_active)
FROM legacy.fin_ledger l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  ledger_code = EXCLUDED.ledger_code, ledger_name = EXCLUDED.ledger_name,
  currency = EXCLUDED.currency, status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_journal (legacy_id, journal_no, journal_date, debit, credit, currency)
SELECT btrim(l.id::text), btrim(l.journal_no), coalesce(l.journal_date, current_date),
       align.norm_amount(l.debit), align.norm_amount(l.credit), align.norm_currency(l.currency)
FROM legacy.fin_journal l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  journal_no = EXCLUDED.journal_no, journal_date = EXCLUDED.journal_date,
  debit = EXCLUDED.debit, credit = EXCLUDED.credit,
  currency = EXCLUDED.currency, migrated_at = now();

INSERT INTO align.fin_asset (legacy_id, asset_code, asset_name, original_value, status)
SELECT btrim(l.id::text), btrim(l.asset_code), btrim(l.asset_name),
       align.norm_amount(l.original_value), align.norm_status(l.is_active)
FROM legacy.fin_asset l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  asset_code = EXCLUDED.asset_code, asset_name = EXCLUDED.asset_name,
  original_value = EXCLUDED.original_value, status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_depreciation (legacy_id, asset_id, period, amount)
SELECT btrim(l.id::text), a.id, btrim(l.period), align.norm_amount(l.amount)
FROM legacy.fin_depreciation l
LEFT JOIN align.fin_asset a ON a.legacy_id = btrim(l.asset_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  asset_id = EXCLUDED.asset_id, period = EXCLUDED.period,
  amount = EXCLUDED.amount, migrated_at = now();

INSERT INTO align.fin_bank_account (legacy_id, bank_name, account_no, currency, status)
SELECT btrim(l.id::text), btrim(l.bank_name), btrim(l.account_no),
       align.norm_currency(l.currency), align.norm_status(l.is_active)
FROM legacy.fin_bank_account l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  bank_name = EXCLUDED.bank_name, account_no = EXCLUDED.account_no,
  currency = EXCLUDED.currency, status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_expense (legacy_id, expense_no, expense_date, amount, currency, status)
SELECT btrim(l.id::text), btrim(l.expense_no), coalesce(l.expense_date, current_date),
       align.norm_amount(l.amount), align.norm_currency(l.currency), align.norm_status(l.is_active)
FROM legacy.fin_expense l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  expense_no = EXCLUDED.expense_no, expense_date = EXCLUDED.expense_date,
  amount = EXCLUDED.amount, currency = EXCLUDED.currency,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_reimburse (legacy_id, reimburse_no, employee_id, amount, currency, status)
SELECT btrim(l.id::text), btrim(l.reimburse_no), e.id,
       align.norm_amount(l.amount), align.norm_currency(l.currency), align.norm_status(l.is_active)
FROM legacy.fin_reimburse l
LEFT JOIN align.hr_employee e ON e.legacy_id = btrim(l.employee_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  reimburse_no = EXCLUDED.reimburse_no, employee_id = EXCLUDED.employee_id,
  amount = EXCLUDED.amount, currency = EXCLUDED.currency,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_contract (legacy_id, contract_no, amount, currency, status)
SELECT btrim(l.id::text), btrim(l.contract_no), align.norm_amount(l.amount),
       align.norm_currency(l.currency), align.norm_status(l.is_active)
FROM legacy.fin_contract l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  contract_no = EXCLUDED.contract_no, amount = EXCLUDED.amount,
  currency = EXCLUDED.currency, status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_settlement (legacy_id, settlement_no, settlement_date, amount, currency, status)
SELECT btrim(l.id::text), btrim(l.settlement_no), coalesce(l.settlement_date, current_date),
       align.norm_amount(l.amount), align.norm_currency(l.currency), align.norm_status(l.is_active)
FROM legacy.fin_settlement l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  settlement_no = EXCLUDED.settlement_no, settlement_date = EXCLUDED.settlement_date,
  amount = EXCLUDED.amount, currency = EXCLUDED.currency,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.fin_period (legacy_id, period_code, fiscal_year, status)
SELECT btrim(l.id::text), btrim(l.period_code),
       coalesce(l.fiscal_year, extract(year from current_date)::int), align.norm_status(l.is_active)
FROM legacy.fin_period l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  period_code = EXCLUDED.period_code, fiscal_year = EXCLUDED.fiscal_year,
  status = EXCLUDED.status, migrated_at = now();

-- ===== 人事域 =====
-- 部门: 先迁无父节点, 再回填 parent_id (两阶段避免自引用顺序问题)
INSERT INTO align.hr_department (legacy_id, dept_code, dept_name, dept_type, status)
SELECT btrim(l.id::text), btrim(l.dept_code), btrim(l.dept_name),
       align.norm_dept_type(l.dept_type), align.norm_status(l.is_active)
FROM legacy.hr_department l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  dept_code = EXCLUDED.dept_code, dept_name = EXCLUDED.dept_name,
  dept_type = EXCLUDED.dept_type, status = EXCLUDED.status, migrated_at = now();

UPDATE align.hr_department d
SET parent_id = p.id
FROM legacy.hr_department l
JOIN align.hr_department p ON p.legacy_id = btrim(l.parent_id::text)
WHERE d.legacy_id = btrim(l.id::text) AND l.parent_id IS NOT NULL;

INSERT INTO align.hr_position (legacy_id, position_code, position_name, status)
SELECT btrim(l.id::text), btrim(l.position_code), btrim(l.position_name), align.norm_status(l.is_active)
FROM legacy.hr_position l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  position_code = EXCLUDED.position_code, position_name = EXCLUDED.position_name,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_employee (legacy_id, employee_no, full_name, gender, dept_id, position_id, employment_type, status)
SELECT btrim(l.id::text), btrim(l.employee_no), btrim(l.full_name),
       align.norm_gender(l.gender), d.id, p.id,
       align.norm_employment_type(l.employment_type), align.norm_status(l.is_active)
FROM legacy.hr_employee l
LEFT JOIN align.hr_department d ON d.legacy_id = btrim(l.dept_id::text)
LEFT JOIN align.hr_position p ON p.legacy_id = btrim(l.position_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  employee_no = EXCLUDED.employee_no, full_name = EXCLUDED.full_name,
  gender = EXCLUDED.gender, dept_id = EXCLUDED.dept_id,
  position_id = EXCLUDED.position_id, employment_type = EXCLUDED.employment_type,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_employee_contract (legacy_id, employee_id, contract_no, start_date, end_date, status)
SELECT btrim(l.id::text), e.id, btrim(l.contract_no), l.start_date, l.end_date, align.norm_status(l.is_active)
FROM legacy.hr_employee_contract l
LEFT JOIN align.hr_employee e ON e.legacy_id = btrim(l.employee_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  employee_id = EXCLUDED.employee_id, contract_no = EXCLUDED.contract_no,
  start_date = EXCLUDED.start_date, end_date = EXCLUDED.end_date,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_attendance (legacy_id, employee_id, work_date, status)
SELECT btrim(l.id::text), e.id, coalesce(l.work_date, current_date), align.norm_status(l.is_active)
FROM legacy.hr_attendance l
LEFT JOIN align.hr_employee e ON e.legacy_id = btrim(l.employee_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  employee_id = EXCLUDED.employee_id, work_date = EXCLUDED.work_date,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_leave (legacy_id, employee_id, leave_type, start_date, end_date, status)
SELECT btrim(l.id::text), e.id, btrim(l.leave_type), l.start_date, l.end_date, align.norm_status(l.is_active)
FROM legacy.hr_leave l
LEFT JOIN align.hr_employee e ON e.legacy_id = btrim(l.employee_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  employee_id = EXCLUDED.employee_id, leave_type = EXCLUDED.leave_type,
  start_date = EXCLUDED.start_date, end_date = EXCLUDED.end_date,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_payroll (legacy_id, employee_id, period, gross_amount, net_amount, currency)
SELECT btrim(l.id::text), e.id, btrim(l.period),
       align.norm_amount(l.gross_amount), align.norm_amount(l.net_amount), align.norm_currency(l.currency)
FROM legacy.hr_payroll l
LEFT JOIN align.hr_employee e ON e.legacy_id = btrim(l.employee_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  employee_id = EXCLUDED.employee_id, period = EXCLUDED.period,
  gross_amount = EXCLUDED.gross_amount, net_amount = EXCLUDED.net_amount,
  currency = EXCLUDED.currency, migrated_at = now();

INSERT INTO align.hr_salary_grade (legacy_id, grade_code, grade_name, status)
SELECT btrim(l.id::text), btrim(l.grade_code), btrim(l.grade_name), align.norm_status(l.is_active)
FROM legacy.hr_salary_grade l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  grade_code = EXCLUDED.grade_code, grade_name = EXCLUDED.grade_name,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_social_insurance (legacy_id, employee_id, insurance_type, amount, currency)
SELECT btrim(l.id::text), e.id, btrim(l.insurance_type),
       align.norm_amount(l.amount), align.norm_currency(l.currency)
FROM legacy.hr_social_insurance l
LEFT JOIN align.hr_employee e ON e.legacy_id = btrim(l.employee_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  employee_id = EXCLUDED.employee_id, insurance_type = EXCLUDED.insurance_type,
  amount = EXCLUDED.amount, currency = EXCLUDED.currency, migrated_at = now();

INSERT INTO align.hr_recruitment (legacy_id, requisition_no, position_id, status)
SELECT btrim(l.id::text), btrim(l.requisition_no), p.id, align.norm_status(l.is_active)
FROM legacy.hr_recruitment l
LEFT JOIN align.hr_position p ON p.legacy_id = btrim(l.position_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  requisition_no = EXCLUDED.requisition_no, position_id = EXCLUDED.position_id,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_candidate (legacy_id, candidate_name, gender, status)
SELECT btrim(l.id::text), btrim(l.candidate_name), align.norm_gender(l.gender), align.norm_status(l.is_active)
FROM legacy.hr_candidate l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  candidate_name = EXCLUDED.candidate_name, gender = EXCLUDED.gender,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_training (legacy_id, training_code, training_name, status)
SELECT btrim(l.id::text), btrim(l.training_code), btrim(l.training_name), align.norm_status(l.is_active)
FROM legacy.hr_training l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  training_code = EXCLUDED.training_code, training_name = EXCLUDED.training_name,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_performance (legacy_id, employee_id, period, score, status)
SELECT btrim(l.id::text), e.id, btrim(l.period),
       coalesce(l.score, 0)::numeric(6,2), align.norm_status(l.is_active)
FROM legacy.hr_performance l
LEFT JOIN align.hr_employee e ON e.legacy_id = btrim(l.employee_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  employee_id = EXCLUDED.employee_id, period = EXCLUDED.period,
  score = EXCLUDED.score, status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_transfer (legacy_id, employee_id, from_dept_id, to_dept_id, status)
SELECT btrim(l.id::text), e.id, fd.id, td.id, align.norm_status(l.is_active)
FROM legacy.hr_transfer l
LEFT JOIN align.hr_employee e ON e.legacy_id = btrim(l.employee_id::text)
LEFT JOIN align.hr_department fd ON fd.legacy_id = btrim(l.from_dept_id::text)
LEFT JOIN align.hr_department td ON td.legacy_id = btrim(l.to_dept_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  employee_id = EXCLUDED.employee_id, from_dept_id = EXCLUDED.from_dept_id,
  to_dept_id = EXCLUDED.to_dept_id, status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_resignation (legacy_id, employee_id, resign_date, status)
SELECT btrim(l.id::text), e.id, l.resign_date, align.norm_status(l.is_active)
FROM legacy.hr_resignation l
LEFT JOIN align.hr_employee e ON e.legacy_id = btrim(l.employee_id::text)
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  employee_id = EXCLUDED.employee_id, resign_date = EXCLUDED.resign_date,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_job_level (legacy_id, level_code, level_name, status)
SELECT btrim(l.id::text), btrim(l.level_code), btrim(l.level_name), align.norm_status(l.is_active)
FROM legacy.hr_job_level l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  level_code = EXCLUDED.level_code, level_name = EXCLUDED.level_name,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_holiday (legacy_id, holiday_date, holiday_name, status)
SELECT btrim(l.id::text), coalesce(l.holiday_date, current_date), btrim(l.holiday_name), align.norm_status(l.is_active)
FROM legacy.hr_holiday l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  holiday_date = EXCLUDED.holiday_date, holiday_name = EXCLUDED.holiday_name,
  status = EXCLUDED.status, migrated_at = now();

INSERT INTO align.hr_org_unit (legacy_id, org_code, org_name, dept_type, status)
SELECT btrim(l.id::text), btrim(l.org_code), btrim(l.org_name),
       align.norm_dept_type(l.org_type), align.norm_status(l.is_active)
FROM legacy.hr_org_unit l
WHERE l.id IS NOT NULL
ON CONFLICT (legacy_id) DO UPDATE SET
  org_code = EXCLUDED.org_code, org_name = EXCLUDED.org_name,
  dept_type = EXCLUDED.dept_type, status = EXCLUDED.status, migrated_at = now();

-- ---------------------------------------------------------------------------
-- 3. 迁移校验: 行数一致性 (legacy vs align), 不一致则抛错回滚
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_tbl text;
  v_legacy_cnt bigint;
  v_align_cnt bigint;
  v_tables text[] := ARRAY[
    'fin_account','fin_voucher','fin_invoice','fin_payment','fin_receipt','fin_budget',
    'fin_cost_center','fin_tax_rate','fin_ledger','fin_journal','fin_asset','fin_depreciation',
    'fin_bank_account','fin_expense','fin_reimburse','fin_contract','fin_settlement','fin_period',
    'hr_department','hr_position','hr_employee','hr_employee_contract','hr_attendance','hr_leave',
    'hr_payroll','hr_salary_grade','hr_social_insurance','hr_recruitment','hr_candidate','hr_training',
    'hr_performance','hr_transfer','hr_resignation','hr_job_level','hr_holiday','hr_org_unit'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_tables LOOP
    EXECUTE format('SELECT count(*) FROM legacy.%I WHERE id IS NOT NULL', v_tbl) INTO v_legacy_cnt;
    EXECUTE format('SELECT count(*) FROM align.%I', v_tbl) INTO v_align_cnt;
    IF v_legacy_cnt <> v_align_cnt THEN
      RAISE EXCEPTION 'T-X2-finance-hr 行数不一致: % legacy=% align=%', v_tbl, v_legacy_cnt, v_align_cnt;
    END IF;
  END LOOP;
  RAISE NOTICE 'T-X2-finance-hr: 36 表迁移校验通过';
END $$;

COMMIT;
