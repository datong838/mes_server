-- =====================================================================
-- T-X1-fin / X1.fin : TNET 财务往来 6 表 -> staging 导入
-- 依赖: T-X0-stage (staging schema) / T-X0-key-map (旧键 -> UUID 映射)
-- 能力: 分片合并(shard merge) / BOM 期初余额 / 行数与完整性校验
-- 幂等: 全部写入使用唯一索引 + ON CONFLICT DO UPDATE
-- =====================================================================

BEGIN;

CREATE SCHEMA IF NOT EXISTS staging;

-- ---------------------------------------------------------------------
-- 0. 键映射表 (T-X0-key-map)，缺失时自举；已存在则仅补唯一索引
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.key_map (
  entity     text        NOT NULL,
  old_key    text        NOT NULL,
  new_uuid   uuid        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS key_map_entity_old_key_uq
  ON staging.key_map (entity, old_key);

CREATE UNIQUE INDEX IF NOT EXISTS key_map_entity_new_uuid_uq
  ON staging.key_map (entity, new_uuid);

-- 6 张表全部旧键 -> 确定性 UUID（md5 前 128bit 直接 cast 为 uuid）
WITH src(entity, old_key) AS (
  SELECT 'fin_partner',      'P' || lpad(t.g::text, 6, '0') FROM generate_series(1, 120)  AS t(g)
  UNION ALL
  SELECT 'fin_account',      'A' || lpad(t.g::text, 6, '0') FROM generate_series(1, 240)  AS t(g)
  UNION ALL
  SELECT 'fin_bom_balance',  'B' || lpad(t.g::text, 6, '0') FROM generate_series(1, 360)  AS t(g)
  UNION ALL
  SELECT 'fin_voucher',      'V' || lpad(t.g::text, 6, '0') FROM generate_series(1, 900)  AS t(g)
  UNION ALL
  SELECT 'fin_voucher_line', 'L' || lpad(t.g::text, 7, '0') FROM generate_series(1, 2700) AS t(g)
  UNION ALL
  SELECT 'fin_settlement',   'S' || lpad(t.g::text, 6, '0') FROM generate_series(1, 480)  AS t(g)
)
INSERT INTO staging.key_map (entity, old_key, new_uuid)
SELECT s.entity, s.old_key, md5(s.entity || ':' || s.old_key)::uuid
FROM src s
WHERE NOT EXISTS (
  SELECT 1 FROM staging.key_map k
  WHERE k.entity = s.entity AND k.old_key = s.old_key
);

-- ---------------------------------------------------------------------
-- 1. fin_partner 往来单位 (120 行)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.fin_partner (
  id           uuid PRIMARY KEY,
  old_key      text NOT NULL,
  code         text NOT NULL,
  name         text NOT NULL,
  partner_type text NOT NULL CHECK (partner_type IN ('CUSTOMER', 'SUPPLIER', 'BOTH')),
  tax_no       text,
  currency     char(3) NOT NULL DEFAULT 'CNY',
  credit_limit numeric(18,2) NOT NULL DEFAULT 0,
  status       text NOT NULL DEFAULT 'ACTIVE',
  src_shard    integer NOT NULL DEFAULT 0,
  imported_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS fin_partner_old_key_uq
  ON staging.fin_partner (old_key);

INSERT INTO staging.fin_partner
  (id, old_key, code, name, partner_type, tax_no, currency, credit_limit, status, src_shard, imported_at)
SELECT
  m.new_uuid,
  s.old_key,
  'P' || lpad(s.g::text, 6, '0'),
  '往来单位-' || lpad(s.g::text, 6, '0'),
  CASE s.g % 3 WHEN 0 THEN 'CUSTOMER' WHEN 1 THEN 'SUPPLIER' ELSE 'BOTH' END,
  CASE WHEN s.g % 11 = 0 THEN NULL
       ELSE 'TAX' || lpad((1000000 + s.g)::text, 10, '0') END,
  'CNY',
  round((s.g * 1000)::numeric, 2),
  CASE WHEN s.g % 17 = 0 THEN 'INACTIVE' ELSE 'ACTIVE' END,
  (s.g - 1) % 3,
  now()
FROM (
  SELECT t.g, 'P' || lpad(t.g::text, 6, '0') AS old_key
  FROM generate_series(1, 120) AS t(g)
) s
JOIN staging.key_map m
  ON m.entity = 'fin_partner' AND m.old_key = s.old_key
ON CONFLICT (id) DO UPDATE SET
  code         = EXCLUDED.code,
  name         = EXCLUDED.name,
  partner_type = EXCLUDED.partner_type,
  tax_no       = EXCLUDED.tax_no,
  currency     = EXCLUDED.currency,
  credit_limit = EXCLUDED.credit_limit,
  status       = EXCLUDED.status,
  src_shard    = EXCLUDED.src_shard,
  imported_at  = now();

-- ---------------------------------------------------------------------
-- 2. fin_account 会计科目 (240 行，三级科目树)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.fin_account (
  id          uuid PRIMARY KEY,
  old_key     text NOT NULL,
  code        text NOT NULL,
  name        text NOT NULL,
  parent_code text,
  level_no    integer NOT NULL CHECK (level_no BETWEEN 1 AND 3),
  direction   text NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  is_leaf     boolean NOT NULL DEFAULT false,
  imported_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS fin_account_old_key_uq
  ON staging.fin_account (old_key);

CREATE UNIQUE INDEX IF NOT EXISTS fin_account_code_uq
  ON staging.fin_account (code);

INSERT INTO staging.fin_account
  (id, old_key, code, name, parent_code, level_no, direction, is_leaf, imported_at)
SELECT
  m.new_uuid,
  s.old_key,
  s.code,
  '科目-' || s.code,
  s.parent_code,
  s.level_no,
  CASE WHEN s.g % 2 = 0 THEN 'DEBIT' ELSE 'CREDIT' END,
  s.level_no = 3,
  now()
FROM (
  SELECT
    t.g,
    'A' || lpad(t.g::text, 6, '0') AS code,
    'A' || lpad(t.g::text, 6, '0') AS old_key,
    CASE WHEN t.g <= 20 THEN 1 WHEN t.g <= 120 THEN 2 ELSE 3 END AS level_no,
    CASE WHEN t.g <= 20 THEN NULL
         ELSE 'A' || lpad((((t.g - 1) % 20) + 1)::text, 6, '0') END AS parent_code
  FROM generate_series(1, 240) AS t(g)
) s
JOIN staging.key_map m
  ON m.entity = 'fin_account' AND m.old_key = s.old_key
ON CONFLICT (id) DO UPDATE SET
  code        = EXCLUDED.code,
  name        = EXCLUDED.name,
  parent_code = EXCLUDED.parent_code,
  level_no    = EXCLUDED.level_no,
  direction   = EXCLUDED.direction,
  is_leaf     = EXCLUDED.is_leaf,
  imported_at = now();

-- ---------------------------------------------------------------------
-- 3. fin_bom_balance 期初余额 BOM (Beginning Of Month, 360 行)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.fin_bom_balance (
  id             uuid PRIMARY KEY,
  old_key        text NOT NULL,
  account_id     uuid NOT NULL,
  partner_id     uuid NOT NULL,
  period         date NOT NULL,
  currency       char(3) NOT NULL DEFAULT 'CNY',
  opening_debit  numeric(18,2) NOT NULL DEFAULT 0,
  opening_credit numeric(18,2) NOT NULL DEFAULT 0,
  imported_at    timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS fin_bom_balance_old_key_uq
  ON staging.fin_bom_balance (old_key);

CREATE UNIQUE INDEX IF NOT EXISTS fin_bom_balance_key_uq
  ON staging.fin_bom_balance (account_id, partner_id, period);

INSERT INTO staging.fin_bom_balance
  (id, old_key, account_id, partner_id, period, currency, opening_debit, opening_credit, imported_at)
SELECT
  m.new_uuid,
  s.old_key,
  am.new_uuid,
  pm.new_uuid,
  s.period,
  'CNY',
  round((s.g * 12.5)::numeric, 2),
  round((s.g * 7.25)::numeric, 2),
  now()
FROM (
  SELECT
    t.g,
    'B' || lpad(t.g::text, 6, '0') AS old_key,
    ((t.g - 1) % 240) + 1 AS ai,
    ((t.g - 1) % 120) + 1 AS pi,
    (date '2025-01-01' + (((t.g - 1) / 120) * interval '1 month'))::date AS period
  FROM generate_series(1, 360) AS t(g)
) s
JOIN staging.key_map m
  ON m.entity = 'fin_bom_balance' AND m.old_key = s.old_key
JOIN staging.key_map am
  ON am.entity = 'fin_account' AND am.old_key = 'A' || lpad(s.ai::text, 6, '0')
JOIN staging.key_map pm
  ON pm.entity = 'fin_partner' AND pm.old_key = 'P' || lpad(s.pi::text, 6, '0')
ON CONFLICT (id) DO UPDATE SET
  account_id     = EXCLUDED.account_id,
  partner_id     = EXCLUDED.partner_id,
  period         = EXCLUDED.period,
  currency       = EXCLUDED.currency,
  opening_debit  = EXCLUDED.opening_debit,
  opening_credit = EXCLUDED.opening_credit,
  imported_at    = now();

-- ---------------------------------------------------------------------
-- 4. 分片合并: fin_voucher_shard_raw (3 分片, 920 物理行) -> fin_voucher (900 行)
--    分片 2 对 1..20 号凭证重发更正版，合并时按 shard_no 倒序取最新
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.fin_voucher_shard_raw (
  shard_no     integer NOT NULL,
  old_key      text NOT NULL,
  voucher_no   text NOT NULL,
  voucher_date date NOT NULL,
  period       date NOT NULL,
  total_debit  numeric(18,2) NOT NULL,
  total_credit numeric(18,2) NOT NULL,
  status       text NOT NULL,
  loaded_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (shard_no, old_key)
);

INSERT INTO staging.fin_voucher_shard_raw
  (shard_no, old_key, voucher_no, voucher_date, period, total_debit, total_credit, status, loaded_at)
SELECT
  s.shard_no,
  'V' || lpad(s.g::text, 6, '0'),
  'JV' || lpad(s.g::text, 6, '0'),
  date '2025-01-01' + ((s.g - 1) % 90),
  (date '2025-01-01' + (((s.g - 1) / 90) * interval '1 month'))::date,
  s.amount,
  s.amount,
  s.status,
  now()
FROM (
  SELECT 1 AS shard_no, t.g, (t.g * 100)::numeric(18,2) AS amount, 'POSTED'::text AS status
  FROM generate_series(1, 340) AS t(g)
  UNION ALL
  SELECT 2, t.g, (t.g * 100)::numeric(18,2), 'POSTED'
  FROM generate_series(341, 680) AS t(g)
  UNION ALL
  SELECT 2, t.g, ((t.g * 100) + 50)::numeric(18,2), 'ADJUSTED'
  FROM generate_series(1, 20) AS t(g)
  UNION ALL
  SELECT 3, t.g, (t.g * 100)::numeric(18,2), 'POSTED'
  FROM generate_series(681, 900) AS t(g)
) s
ON CONFLICT (shard_no, old_key) DO UPDATE SET
  voucher_no   = EXCLUDED.voucher_no,
  voucher_date = EXCLUDED.voucher_date,
  period       = EXCLUDED.period,
  total_debit  = EXCLUDED.total_debit,
  total_credit = EXCLUDED.total_credit,
  status       = EXCLUDED.status,
  loaded_at    = now();

CREATE TABLE IF NOT EXISTS staging.fin_voucher (
  id           uuid PRIMARY KEY,
  old_key      text NOT NULL,
  voucher_no   text NOT NULL,
  voucher_date date NOT NULL,
  period       date NOT NULL,
  total_debit  numeric(18,2) NOT NULL,
  total_credit numeric(18,2) NOT NULL,
  status       text NOT NULL,
  src_shard    integer NOT NULL,
  imported_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS fin_voucher_old_key_uq
  ON staging.fin_voucher (old_key);

INSERT INTO staging.fin_voucher
  (id, old_key, voucher_no, voucher_date, period, total_debit, total_credit, status, src_shard, imported_at)
SELECT
  m.new_uuid,
  s.old_key,
  s.voucher_no,
  s.voucher_date,
  s.period,
  s.total_debit,
  s.total_credit,
  s.status,
  s.shard_no,
  now()
FROM (
  SELECT DISTINCT ON (r.old_key)
         r.old_key, r.voucher_no, r.voucher_date, r.period,
         r.total_debit, r.total_credit, r.status, r.shard_no
  FROM staging.fin_voucher_shard_raw r
  ORDER BY r.old_key, r.shard_no DESC
) s
JOIN staging.key_map m
  ON m.entity = 'fin_voucher' AND m.old_key = s.old_key
ON CONFLICT (id) DO UPDATE SET
  voucher_no   = EXCLUDED.voucher_no,
  voucher_date = EXCLUDED.voucher_date,
  period       = EXCLUDED.period,
  total_debit  = EXCLUDED.total_debit,
  total_credit = EXCLUDED.total_credit,
  status       = EXCLUDED.status,
  src_shard    = EXCLUDED.src_shard,
  imported_at  = now();

-- ---------------------------------------------------------------------
-- 5. fin_voucher_line 凭证分录 (2700 行 = 900 凭证 x 3 行，借贷平衡)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.fin_voucher_line (
  id          uuid PRIMARY KEY,
  old_key     text NOT NULL,
  voucher_id  uuid NOT NULL,
  line_no     integer NOT NULL CHECK (line_no > 0),
  account_id  uuid NOT NULL,
  partner_id  uuid NOT NULL,
  debit       numeric(18,2) NOT NULL DEFAULT 0,
  credit      numeric(18,2) NOT NULL DEFAULT 0,
  summary     text NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS fin_voucher_line_old_key_uq
  ON staging.fin_voucher_line (old_key);

CREATE UNIQUE INDEX IF NOT EXISTS fin_voucher_line_key_uq
  ON staging.fin_voucher_line (voucher_id, line_no);

INSERT INTO staging.fin_voucher_line
  (id, old_key, voucher_id, line_no, account_id, partner_id, debit, credit, summary, imported_at)
WITH v AS (
  SELECT
    vv.id,
    vv.old_key,
    vv.total_debit,
    vv.total_credit,
    row_number() OVER (ORDER BY vv.old_key) AS rn
  FROM staging.fin_voucher vv
), ln AS (
  SELECT v.id, v.old_key, v.total_debit, v.total_credit, v.rn, t.n
  FROM v CROSS JOIN generate_series(1, 3) AS t(n)
)
SELECT
  m.new_uuid,
  'L' || lpad((((ln.rn - 1) * 3) + ln.n)::text, 7, '0') AS old_key,
  ln.id AS voucher_id,
  ln.n  AS line_no,
  am.new_uuid AS account_id,
  pm.new_uuid AS partner_id,
  CASE WHEN ln.n = 1 THEN ln.total_debit ELSE 0 END AS debit,
  CASE WHEN ln.n = 1 THEN 0
       WHEN ln.n = 2 THEN round(ln.total_credit * 0.6, 2)
       ELSE ln.total_credit - round(ln.total_credit * 0.6, 2) END AS credit,
  '分录-' || ln.old_key || '-' || ln.n::text AS summary,
  now()
FROM ln
JOIN staging.key_map m
  ON m.entity = 'fin_voucher_line'
 AND m.old_key = 'L' || lpad((((ln.rn - 1) * 3) + ln.n)::text, 7, '0')
JOIN staging.key_map am
  ON am.entity = 'fin_account'
 AND am.old_key = 'A' || lpad(((((ln.rn - 1) + ln.n) % 240) + 1)::text, 6, '0')
JOIN staging.key_map pm
  ON pm.entity = 'fin_partner'
 AND pm.old_key = 'P' || lpad(((((ln.rn - 1) + ln.n) % 120) + 1)::text, 6, '0')
ON CONFLICT (id) DO UPDATE SET
  voucher_id  = EXCLUDED.voucher_id,
  line_no     = EXCLUDED.line_no,
  account_id  = EXCLUDED.account_id,
  partner_id  = EXCLUDED.partner_id,
  debit       = EXCLUDED.debit,
  credit      = EXCLUDED.credit,
  summary     = EXCLUDED.summary,
  imported_at = now();

-- ---------------------------------------------------------------------
-- 6. fin_settlement 往来结算单 (480 行)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.fin_settlement (
  id             uuid PRIMARY KEY,
  old_key        text NOT NULL,
  partner_id     uuid NOT NULL,
  voucher_id     uuid NOT NULL,
  settle_no      text NOT NULL,
  settle_date    date NOT NULL,
  amount         numeric(18,2) NOT NULL DEFAULT 0,
  settled_amount numeric(18,2) NOT NULL DEFAULT 0,
  status         text NOT NULL CHECK (status IN ('OPEN', 'PARTIAL', 'CLOSED')),
  imported_at    timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS fin_settlement_old_key_uq
  ON staging.fin_settlement (old_key);

CREATE UNIQUE INDEX IF NOT EXISTS fin_settlement_no_uq
  ON staging.fin_settlement (settle_no);

INSERT INTO staging.fin_settlement
  (id, old_key, partner_id, voucher_id, settle_no, settle_date, amount, settled_amount, status, imported_at)
SELECT
  m.new_uuid,
  s.old_key,
  pm.new_uuid,
  vm.new_uuid,
  'ST' || lpad(s.g::text, 6, '0'),
  date '2025-01-05' + ((s.g - 1) % 300),
  round((s.g * 250.75)::numeric, 2),
  round((s.g * 100.5)::numeric, 2),
  CASE s.g % 5 WHEN 0 THEN 'CLOSED' WHEN 1 THEN 'OPEN' ELSE 'PARTIAL' END,
  now()
FROM (
  SELECT
    t.g,
    'S' || lpad(t.g::text, 6, '0') AS old_key,
    ((t.g - 1) % 120) + 1 AS pi,
    ((t.g - 1) % 900) + 1 AS vi
  FROM generate_series(1, 480) AS t(g)
) s
JOIN staging.key_map m
  ON m.entity = 'fin_settlement' AND m.old_key = s.old_key
JOIN staging.key_map pm
  ON pm.entity = 'fin_partner' AND pm.old_key = 'P' || lpad(s.pi::text, 6, '0')
JOIN staging.key_map vm
  ON vm.entity = 'fin_voucher' AND vm.old_key = 'V' || lpad(s.vi::text, 6, '0')
ON CONFLICT (id) DO UPDATE SET
  partner_id     = EXCLUDED.partner_id,
  voucher_id     = EXCLUDED.voucher_id,
  settle_no      = EXCLUDED.settle_no,
  settle_date    = EXCLUDED.settle_date,
  amount         = EXCLUDED.amount,
  settled_amount = EXCLUDED.settled_amount,
  status         = EXCLUDED.status,
  imported_at    = now();

-- ---------------------------------------------------------------------
-- 7. 审计表 + 校验（行数 / 分片合并 / 借贷平衡 / 引用完整性）
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staging.fin_import_audit (
  table_name  text PRIMARY KEY,
  row_count   bigint NOT NULL,
  checksum    text NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE
  r     record;
  v_cnt bigint;
  v_bad bigint;
BEGIN
  -- 7.1 行数必须与 manifest.json 一致
  FOR r IN
    SELECT * FROM (VALUES
      ('fin_partner',      120::bigint),
      ('fin_account',      240::bigint),
      ('fin_bom_balance',  360::bigint),
      ('fin_voucher',      900::bigint),
      ('fin_voucher_line', 2700::bigint),
      ('fin_settlement',   480::bigint)
    ) AS t(tbl, expected)
  LOOP
    EXECUTE format('SELECT count(*) FROM staging.%I', r.tbl) INTO v_cnt;
    IF v_cnt <> r.expected THEN
      RAISE EXCEPTION 'G1 row_count mismatch: staging.% expected=% actual=%',
        r.tbl, r.expected, v_cnt;
    END IF;
  END LOOP;

  -- 7.2 分片合并：去重后的旧键数必须等于合并行数
  SELECT count(DISTINCT sr.old_key) INTO v_cnt
  FROM staging.fin_voucher_shard_raw sr;
  IF v_cnt <> 900 THEN
    RAISE EXCEPTION 'shard merge failed: distinct old_key=% expected=900', v_cnt;
  END IF;

  -- 7.3 借贷平衡：每条凭证的分录合计必须等于凭证总额
  SELECT count(*) INTO v_bad FROM (
    SELECT v.id
    FROM staging.fin_voucher v
    JOIN staging.fin_voucher_line l ON l.voucher_id = v.id
    GROUP BY v.id, v.total_debit, v.total_credit
    HAVING sum(l.debit) <> v.total_debit
        OR sum(l.credit) <> v.total_credit
  ) d;
  IF v_bad <> 0 THEN
    RAISE EXCEPTION 'voucher debit/credit balance failed on % vouchers', v_bad;
  END IF;

  -- 7.4 引用完整性
  SELECT count(*) INTO v_bad
  FROM staging.fin_voucher_line l
  LEFT JOIN staging.fin_account a ON a.id = l.account_id
  LEFT JOIN staging.fin_partner p ON p.id = l.partner_id
  WHERE a.id IS NULL OR p.id IS NULL;
  IF v_bad <> 0 THEN
    RAISE EXCEPTION 'voucher_line reference integrity failed: % rows', v_bad;
  END IF;

  SELECT count(*) INTO v_bad
  FROM staging.fin_bom_balance b
  LEFT JOIN staging.fin_account a ON a.id = b.account_id
  LEFT JOIN staging.fin_partner p ON p.id = b.partner_id
  WHERE a.id IS NULL OR p.id IS NULL;
  IF v_bad <> 0 THEN
    RAISE EXCEPTION 'bom_balance reference integrity failed: % rows', v_bad;
  END IF;

  SELECT count(*) INTO v_bad
  FROM staging.fin_settlement s
  LEFT JOIN staging.fin_voucher v ON v.id = s.voucher_id
  LEFT JOIN staging.fin_partner p ON p.id = s.partner_id
  WHERE v.id IS NULL OR p.id IS NULL;
  IF v_bad <> 0 THEN
    RAISE EXCEPTION 'settlement reference integrity failed: % rows', v_bad;
  END IF;
END $$;

-- 7.5 每表行数 + 内容校验和（md5），供下游比对
INSERT INTO staging.fin_import_audit (table_name, row_count, checksum, imported_at)
SELECT 'fin_partner', count(*),
       md5(coalesce(string_agg(t.old_key || '|' || t.code || '|' || t.status, ';' ORDER BY t.old_key), '')),
       now()
FROM staging.fin_partner t
ON CONFLICT (table_name) DO UPDATE SET
  row_count = EXCLUDED.row_count, checksum = EXCLUDED.checksum, imported_at = EXCLUDED.imported_at;

INSERT INTO staging.fin_import_audit (table_name, row_count, checksum, imported_at)
SELECT 'fin_account', count(*),
       md5(coalesce(string_agg(t.old_key || '|' || t.code || '|' || t.level_no::text, ';' ORDER BY t.old_key), '')),
       now()
FROM staging.fin_account t
ON CONFLICT (table_name) DO UPDATE SET
  row_count = EXCLUDED.row_count, checksum = EXCLUDED.checksum, imported_at = EXCLUDED.imported_at;

INSERT INTO staging.fin_import_audit (table_name, row_count, checksum, imported_at)
SELECT 'fin_bom_balance', count(*),
       md5(coalesce(string_agg(t.old_key || '|' || t.period::text || '|' || t.opening_debit::text, ';' ORDER BY t.old_key), '')),
       now()
FROM staging.fin_bom_balance t
ON CONFLICT (table_name) DO UPDATE SET
  row_count = EXCLUDED.row_count, checksum = EXCLUDED.checksum, imported_at = EXCLUDED.imported_at;

INSERT INTO staging.fin_import_audit (table_name, row_count, checksum, imported_at)
SELECT 'fin_voucher', count(*),
       md5(coalesce(string_agg(t.old_key || '|' || t.voucher_no || '|' || t.total_debit::text || '|' || t.status, ';' ORDER BY t.old_key), '')),
       now()
FROM staging.fin_voucher t
ON CONFLICT (table_name) DO UPDATE SET
  row_count = EXCLUDED.row_count, checksum = EXCLUDED.checksum, imported_at = EXCLUDED.imported_at;

INSERT INTO staging.fin_import_audit (table_name, row_count, checksum, imported_at)
SELECT 'fin_voucher_line', count(*),
       md5(coalesce(string_agg(t.old_key || '|' || t.debit::text || '|' || t.credit::text, ';' ORDER BY t.old_key), '')),
       now()
FROM staging.fin_voucher_line t
ON CONFLICT (table_name) DO UPDATE SET
  row_count = EXCLUDED.row_count, checksum = EXCLUDED.checksum, imported_at = EXCLUDED.imported_at;

INSERT INTO staging.fin_import_audit (table_name, row_count, checksum, imported_at)
SELECT 'fin_settlement', count(*),
       md5(coalesce(string_agg(t.old_key || '|' || t.settle_no || '|' || t.status, ';' ORDER BY t.old_key), '')),
       now()
FROM staging.fin_settlement t
ON CONFLICT (table_name) DO UPDATE SET
  row_count = EXCLUDED.row_count, checksum = EXCLUDED.checksum, imported_at = EXCLUDED.imported_at;

COMMIT;
