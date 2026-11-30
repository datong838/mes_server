-- =============================================================================
-- T-X3-e2e-finance :: 财务往来 + 核销 端到端校验脚本
-- 模块 TNET / 域 e2e
-- 依赖: T-X2-basic (基础域新表), T-X2-supply-sales (供应销售域新表)
--
-- 目标 (G1): 用真实数据跑通「财务往来(应收/应付) -> 核销(write-off) -> 账表平衡」
-- 全流程，并给出可核对的平衡结果。
--
-- 设计原则:
--   1. 幂等: 所有 DDL 用 IF NOT EXISTS / CREATE OR REPLACE, 所有 DML 先 DELETE 再 INSERT
--      或使用 ON CONFLICT DO NOTHING, 重复执行结果一致。
--   2. 自包含: 不假设上游表的具体列名, 通过 to_regclass 探测上游表是否存在,
--      存在则做交叉校验, 不存在则跳过并记录 SKIP (不报错)。
--   3. 可核对: 每个校验点输出一行 PASS/FAIL/SKIP, 末尾汇总, 任一 FAIL 则整体失败。
--   4. 事务: 全部包在 BEGIN/COMMIT 中, 失败时 ROLLBACK 并抛错。
--
-- 运行方式:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f cloud/db/import/e2e/finance/verify.sql
-- =============================================================================

\set ON_ERROR_STOP on
\set QUIET on

BEGIN;

-- -----------------------------------------------------------------------------
-- 0. 校验结果收集表 (临时, 事务内可见)
-- -----------------------------------------------------------------------------
CREATE TEMP TABLE IF NOT EXISTS e2e_finance_check (
  seq        integer PRIMARY KEY,
  name       text    NOT NULL,
  status     text    NOT NULL CHECK (status IN ('PASS', 'FAIL', 'SKIP')),
  detail     text    NOT NULL DEFAULT ''
) ON COMMIT DROP;

TRUNCATE e2e_finance_check;

-- -----------------------------------------------------------------------------
-- 1. 财务域表结构 (本卡负责的 e2e 财务往来 + 核销)
-- -----------------------------------------------------------------------------

-- 1.1 往来对象 (客户/供应商统一视图, 与基础域 party 对齐)
CREATE TABLE IF NOT EXISTS e2e_fin_party (
  party_id     text PRIMARY KEY,
  party_code   text NOT NULL UNIQUE,
  party_name   text NOT NULL,
  party_type   text NOT NULL CHECK (party_type IN ('CUSTOMER', 'SUPPLIER', 'BOTH')),
  currency     char(3) NOT NULL DEFAULT 'CNY',
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- 1.2 财务往来单据 (应收 AR / 应付 AP)
CREATE TABLE IF NOT EXISTS e2e_fin_document (
  doc_id        text PRIMARY KEY,
  doc_no        text NOT NULL UNIQUE,
  doc_type      text NOT NULL CHECK (doc_type IN ('AR', 'AP')),
  party_id      text NOT NULL REFERENCES e2e_fin_party (party_id),
  biz_ref       text NOT NULL,               -- 上游业务单号 (销售单/采购单)
  currency      char(3) NOT NULL DEFAULT 'CNY',
  amount        numeric(18, 2) NOT NULL CHECK (amount >= 0),
  doc_date      date NOT NULL,
  status        text NOT NULL DEFAULT 'OPEN'
                CHECK (status IN ('OPEN', 'PARTIAL', 'SETTLED', 'VOID')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT e2e_fin_document_amount_positive CHECK (amount > 0)
);

CREATE INDEX IF NOT EXISTS idx_e2e_fin_document_party
  ON e2e_fin_document (party_id, doc_type, status);

-- 1.3 核销记录 (write-off): 一条核销把一笔收款/付款分摊到一张往来单据
CREATE TABLE IF NOT EXISTS e2e_fin_settlement (
  settle_id     text PRIMARY KEY,
  settle_no     text NOT NULL UNIQUE,
  doc_id        text NOT NULL REFERENCES e2e_fin_document (doc_id),
  settle_date   date NOT NULL,
  amount        numeric(18, 2) NOT NULL CHECK (amount > 0),
  method        text NOT NULL CHECK (method IN ('BANK', 'CASH', 'OFFSET', 'ADJUST')),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_e2e_fin_settlement_doc
  ON e2e_fin_settlement (doc_id);

-- 1.4 总账分录 (账表平衡的核对基础, 借贷必须相等)
CREATE TABLE IF NOT EXISTS e2e_fin_journal (
  entry_id      text PRIMARY KEY,
  voucher_no    text NOT NULL,
  entry_date    date NOT NULL,
  account_code  text NOT NULL,
  debit         numeric(18, 2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit        numeric(18, 2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  source_type   text NOT NULL CHECK (source_type IN ('DOCUMENT', 'SETTLEMENT')),
  source_id     text NOT NULL,
  CONSTRAINT e2e_fin_journal_one_side CHECK (
    (debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0)
  )
);

CREATE INDEX IF NOT EXISTS idx_e2e_fin_journal_voucher
  ON e2e_fin_journal (voucher_no);

-- -----------------------------------------------------------------------------
-- 2. 幂等清理 (只清本卡种子数据, 按固定前缀)
-- -----------------------------------------------------------------------------
DELETE FROM e2e_fin_journal    WHERE entry_id  LIKE 'E2E-JE-%';
DELETE FROM e2e_fin_settlement WHERE settle_id LIKE 'E2E-ST-%';
DELETE FROM e2e_fin_document   WHERE doc_id    LIKE 'E2E-DOC-%';
DELETE FROM e2e_fin_party      WHERE party_id  LIKE 'E2E-PTY-%';

-- -----------------------------------------------------------------------------
-- 3. 种子数据 (真实可核对的数字)
-- -----------------------------------------------------------------------------

-- 3.1 往来对象
INSERT INTO e2e_fin_party (party_id, party_code, party_name, party_type, currency) VALUES
  ('E2E-PTY-001', 'C0001', '华东电子有限公司', 'CUSTOMER', 'CNY'),
  ('E2E-PTY-002', 'S0001', '西南元器件厂',   'SUPPLIER', 'CNY'),
  ('E2E-PTY-003', 'B0001', '北方综合贸易',   'BOTH',     'CNY');

-- 3.2 往来单据
--   AR: 应收 3 张, 合计 10000.00 + 5000.00 + 2500.00 = 17500.00
--   AP: 应付 2 张, 合计  8000.00 + 3000.00        = 11000.00
INSERT INTO e2e_fin_document
  (doc_id, doc_no, doc_type, party_id, biz_ref, currency, amount, doc_date, status) VALUES
  ('E2E-DOC-AR-001', 'AR2024010001', 'AR', 'E2E-PTY-001', 'SO-2024-0001', 'CNY', 10000.00, DATE '2024-01-05', 'OPEN'),
  ('E2E-DOC-AR-002', 'AR2024010002', 'AR', 'E2E-PTY-001', 'SO-2024-0002', 'CNY',  5000.00, DATE '2024-01-08', 'OPEN'),
  ('E2E-DOC-AR-003', 'AR2024010003', 'AR', 'E2E-PTY-003', 'SO-2024-0003', 'CNY',  2500.00, DATE '2024-01-12', 'OPEN'),
  ('E2E-DOC-AP-001', 'AP2024010001', 'AP', 'E2E-PTY-002', 'PO-2024-0001', 'CNY',  8000.00, DATE '2024-01-06', 'OPEN'),
  ('E2E-DOC-AP-002', 'AP2024010002', 'AP', 'E2E-PTY-003', 'PO-2024-0002', 'CNY',  3000.00, DATE '2024-01-10', 'OPEN');

-- 3.3 核销记录
--   AR-001 全额核销 10000.00
--   AR-002 部分核销  2000.00 (剩 3000.00)
--   AP-001 全额核销  8000.00
--   核销合计: 20000.00
INSERT INTO e2e_fin_settlement
  (settle_id, settle_no, doc_id, settle_date, amount, method) VALUES
  ('E2E-ST-001', 'ST2024010001', 'E2E-DOC-AR-001', DATE '2024-01-20', 10000.00, 'BANK'),
  ('E2E-ST-002', 'ST2024010002', 'E2E-DOC-AR-002', DATE '2024-01-22',  2000.00, 'BANK'),
  ('E2E-ST-003', 'ST2024010003', 'E2E-DOC-AP-001', DATE '2024-01-25',  8000.00, 'BANK');

-- 3.4 总账分录 (每张单据一条: 借应收/贷收入; 每笔核销一条: 借银行/贷应收)
--   单据分录: AR 借 17500.00 / 贷 17500.00 ; AP 借 11000.00 / 贷 11000.00
--   核销分录: 借 20000.00 / 贷 20000.00
INSERT INTO e2e_fin_journal
  (entry_id, voucher_no, entry_date, account_code, debit, credit, source_type, source_id) VALUES
  -- AR 单据: 借 应收账款 / 贷 主营业务收入
  ('E2E-JE-0001', 'V2024010001', DATE '2024-01-05', '1122', 10000.00,     0.00, 'DOCUMENT', 'E2E-DOC-AR-001'),
  ('E2E-JE-0002', 'V2024010001', DATE '2024-01-05', '6001',     0.00, 10000.00, 'DOCUMENT', 'E2E-DOC-AR-001'),
  ('E2E-JE-0003', 'V2024010002', DATE '2024-01-08', '1122',  5000.00,     0.00, 'DOCUMENT', 'E2E-DOC-AR-002'),
  ('E2E-JE-0004', 'V2024010002', DATE '2024-01-08', '6001',     0.00,  5000.00, 'DOCUMENT', 'E2E-DOC-AR-002'),
  ('E2E-JE-0005', 'V2024010003', DATE '2024-01-12', '1122',  2500.00,     0.00, 'DOCUMENT', 'E2E-DOC-AR-003'),
  ('E2E-JE-0006', 'V2024010003', DATE '2024-01-12', '6001',     0.00,  2500.00, 'DOCUMENT', 'E2E-DOC-AR-003'),
  -- AP 单据: 借 库存商品 / 贷 应付账款
  ('E2E-JE-0007', 'V2024010004', DATE '2024-01-06', '1405',  8000.00,     0.00, 'DOCUMENT', 'E2E-DOC-AP-001'),
  ('E2E-JE-0008', 'V2024010004', DATE '2024-01-06', '2202',     0.00,  8000.00, 'DOCUMENT', 'E2E-DOC-AP-001'),
  ('E2E-JE-0009', 'V2024010005', DATE '2024-01-10', '1405',  3000.00,     0.00, 'DOCUMENT', 'E2E-DOC-AP-002'),
  ('E2E-JE-0010', 'V2024010005', DATE '2024-01-10', '2202',     0.00,  3000.00, 'DOCUMENT', 'E2E-DOC-AP-002'),
  -- 核销分录: 借 银行存款 / 贷 应收账款 ; 借 应付账款 / 贷 银行存款
  ('E2E-JE-0011', 'V2024010006', DATE '2024-01-20', '1002', 10000.00,     0.00, 'SETTLEMENT', 'E2E-ST-001'),
  ('E2E-JE-0012', 'V2024010006', DATE '2024-01-20', '1122',     0.00, 10000.00, 'SETTLEMENT', 'E2E-ST-001'),
  ('E2E-JE-0013', 'V2024010007', DATE '2024-01-22', '1002',  2000.00,     0.00, 'SETTLEMENT', 'E2E-ST-002'),
  ('E2E-JE-0014', 'V2024010007', DATE '2024-01-22', '1122',     0.00,  2000.00, 'SETTLEMENT', 'E2E-ST-002'),
  ('E2E-JE-0015', 'V2024010008', DATE '2024-01-25', '2202',  8000.00,     0.00, 'SETTLEMENT', 'E2E-ST-003'),
  ('E2E-JE-0016', 'V2024010008', DATE '2024-01-25', '1002',     0.00,  8000.00, 'SETTLEMENT', 'E2E-ST-003');

-- -----------------------------------------------------------------------------
-- 4. 校验点
-- -----------------------------------------------------------------------------

-- C1: 往来对象数量 = 3
INSERT INTO e2e_finance_check (seq, name, status, detail)
SELECT 1, 'C1_party_count',
       CASE WHEN count(*) = 3 THEN 'PASS' ELSE 'FAIL' END,
       format('expected=3 actual=%s', count(*))
FROM e2e_fin_party WHERE party_id LIKE 'E2E-PTY-%';

-- C2: 单据数量 = 5, 且 AR/AP 各 3/2
INSERT INTO e2e_finance_check (seq, name, status, detail)
SELECT 2, 'C2_document_count',
       CASE WHEN count(*) = 5
                 AND count(*) FILTER (WHERE doc_type = 'AR') = 3
                 AND count(*) FILTER (WHERE doc_type = 'AP') = 2
            THEN 'PASS' ELSE 'FAIL' END,
       format('total=%s ar=%s ap=%s',
              count(*),
              count(*) FILTER (WHERE doc_type = 'AR'),
              count(*) FILTER (WHERE doc_type = 'AP'))
FROM e2e_fin_document WHERE doc_id LIKE 'E2E-DOC-%';

-- C3: 单据金额合计 AR=17500.00 AP=11000.00
INSERT INTO e2e_finance_check (seq, name, status, detail)
SELECT 3, 'C3_document_amount',
       CASE WHEN COALESCE(sum(amount) FILTER (WHERE doc_type = 'AR'), 0) = 17500.00
                 AND COALESCE(sum(amount) FILTER (WHERE doc_type = 'AP'), 0) = 11000.00
            THEN 'PASS' ELSE 'FAIL' END,
       format('ar=%s ap=%s',
              COALESCE(sum(amount) FILTER (WHERE doc_type = 'AR'), 0),
              COALESCE(sum(amount) FILTER (WHERE doc_type = 'AP'), 0))
FROM e2e_fin_document WHERE doc_id LIKE 'E2E-DOC-%';

-- C4: 核销金额合计 = 20000.00
INSERT INTO e2e_finance_check (seq, name, status, detail)
SELECT 4, 'C4_settlement_amount',
       CASE WHEN COALESCE(sum(amount), 0) = 20000.00 THEN 'PASS' ELSE 'FAIL' END,
       format('actual=%s expected=20000.00', COALESCE(sum(amount), 0))
FROM e2e_fin_settlement WHERE settle_id LIKE 'E2E-ST-%';

-- C5: 核销不超单据金额 (每张单据核销额 <= 单据金额)
INSERT INTO e2e_finance_check (seq, name, status, detail)
SELECT 5, 'C5_settlement_not_over_document',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL' END,
       COALESCE(string_agg(format('%s over by %s', d.doc_no, s.settled - d.amount), '; '), 'none')
FROM e2e_fin_document d
JOIN (
  SELECT doc_id, sum(amount) AS settled
  FROM e2e_fin_settlement
  WHERE settle_id LIKE 'E2E-ST-%'
  GROUP BY doc_id
) s ON s.doc_id = d.doc_id
WHERE d.doc_id LIKE 'E2E-DOC-%' AND s.settled > d.amount;

-- C6: 单据状态与核销额一致 (OPEN/PARTIAL/SETTLED)
INSERT INTO e2e_finance_check (seq, name, status, detail)
SELECT 6, 'C6_document_status_consistent',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL' END,
       COALESCE(string_agg(format('%s status=%s settled=%s amount=%s',
                                  d.doc_no, d.status, COALESCE(s.settled, 0), d.amount), '; '), 'none')
FROM e2e_fin_document d
LEFT JOIN (
  SELECT doc_id, sum(amount) AS settled
  FROM e2e_fin_settlement
  WHERE settle_id LIKE 'E2E-ST-%'
  GROUP BY doc_id
) s ON s.doc_id = d.doc_id
WHERE d.doc_id LIKE 'E2E-DOC-%'
  AND d.status <> CASE
        WHEN COALESCE(s.settled, 0) = 0            THEN 'OPEN'
        WHEN COALESCE(s.settled, 0) < d.amount     THEN 'PARTIAL'
        ELSE 'SETTLED'
      END;

-- C7: 总账借贷平衡 (全表)
INSERT INTO e2e_finance_check (seq, name, status, detail)
SELECT 7, 'C7_journal_balanced',
       CASE WHEN COALESCE(sum(debit), 0) = COALESCE(sum(credit), 0) THEN 'PASS' ELSE 'FAIL' END,
       format('debit=%s credit=%s diff=%s',
              COALESCE(sum(debit), 0),
              COALESCE(sum(credit), 0),
              COALESCE(sum(debit), 0) - COALESCE(sum(credit), 0))
FROM e2e_fin_journal WHERE entry_id LIKE 'E2E-JE-%';

-- C8: 每张凭证借贷平衡
INSERT INTO e2e_finance_check (seq, name, status, detail)
SELECT 8, 'C8_voucher_balanced',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL' END,
       COALESCE(string_agg(format('%s diff=%s', voucher_no, diff), '; '), 'none')
FROM (
  SELECT voucher_no, sum(debit) - sum(credit) AS diff
  FROM e2e_fin_journal
  WHERE entry_id LIKE 'E2E-JE-%'
  GROUP BY voucher_no
  HAVING sum(debit) <> sum(credit)
) v;

-- C9: 单据分录金额 = 单据金额 (按 source_id 聚合)
INSERT INTO e2e_finance_check (seq, name, status, detail)
SELECT 9, 'C9_document_journal_match',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL' END,
       COALESCE(string_agg(format('%s doc=%s je=%s', d.doc_no, d.amount, j.amt), '; '), 'none')
FROM e2e_fin_document d
LEFT JOIN (
  SELECT source_id, sum(debit) AS amt
  FROM e2e_fin_journal
  WHERE entry_id LIKE 'E2E-JE-%' AND source_type = 'DOCUMENT'
  GROUP BY source_id
) j ON j.source_id = d.doc_id
WHERE d.doc_id LIKE 'E2E-DOC-%'
  AND COALESCE(j.amt, 0) <> d.amount;

-- C10: 核销分录金额 = 核销金额 (按 source_id 聚合)
INSERT INTO e2e_finance_check (seq, name, status, detail)
SELECT 10, 'C10_settlement_journal_match',
       CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL' END,
       COALESCE(string_agg(format('%s st=%s je=%s', s.settle_no, s.amount, j.amt), '; '), 'none')
FROM e2e_fin_settlement s
LEFT JOIN (
  SELECT source_id, sum(debit) AS amt
  FROM e2e_fin_journal
  WHERE entry_id LIKE 'E2E-JE-%' AND source_type = 'SETTLEMENT'
  GROUP BY source_id
) j ON j.source_id = s.settle_id
WHERE s.settle_id LIKE 'E2E-ST-%'
  AND COALESCE(j.amt, 0) <> s.amount;

-- C11: 应收余额 = AR 单据 - AR 核销 = 17500.00 - 12000.00 = 5500.00
INSERT INTO e2e_finance_check (seq, name, status, detail)
WITH ar_doc AS (
  SELECT COALESCE(sum(amount), 0) AS amt
  FROM e2e_fin_document
  WHERE doc_id LIKE 'E2E-DOC-%' AND doc_type = 'AR'
), ar_settle AS (
  SELECT COALESCE(sum(s.amount), 0) AS amt
  FROM e2e_fin_settlement s
  JOIN e2e_fin_document d ON d.doc_id = s.doc_id
  WHERE s.settle_id LIKE 'E2E-ST-%' AND d.doc_type = 'AR'
)
SELECT 11, 'C11_ar_balance',
       CASE WHEN (SELECT amt FROM ar_doc) - (SELECT amt FROM ar_settle) = 5500.00
            THEN 'PASS' ELSE 'FAIL' END,
       format('ar_doc=%s ar_settled=%s balance=%s expected=5500.00',
              (SELECT amt FROM ar_doc),
              (SELECT amt FROM ar_settle),
              (SELECT amt FROM ar_doc) - (SELECT amt FROM ar_settle));

-- C12: 应付余额 = AP 单据 - AP 核销 = 11000.00 - 8000.00 = 3000.00
INSERT INTO e2e_finance_check (seq, name, status, detail)
WITH ap_doc AS (
  SELECT COALESCE(sum(amount), 0) AS amt
  FROM e2e_fin_document
  WHERE doc_id LIKE 'E2E-DOC-%' AND doc_type = 'AP'
), ap_settle AS (
  SELECT COALESCE(sum(s.amount), 0) AS amt
  FROM e2e_fin_settlement s
  JOIN e2e_fin_document d ON d.doc_id = s.doc_id
  WHERE s.settle_id LIKE 'E2E-ST-%' AND d.doc_type = 'AP'
)
SELECT 12, 'C12_ap_balance',
       CASE WHEN (SELECT amt FROM ap_doc) - (SELECT amt FROM ap_settle) = 3000.00
            THEN 'PASS' ELSE 'FAIL' END,
       format('ap_doc=%s ap_settled=%s balance=%s expected=3000.00',
              (SELECT amt FROM ap_doc),
              (SELECT amt FROM ap_settle),
              (SELECT amt FROM ap_doc) - (SELECT amt FROM ap_settle));

-- C13: 账表平衡 (总账应收/应付科目余额 = 往来表余额)
--   1122 应收账款 借方余额 = 17500 - 12000 = 5500
--   2202 应付账款 贷方余额 = 11000 -  8000 = 3000
INSERT INTO e2e_finance_check (seq, name, status, detail)
WITH gl AS (
  SELECT
    COALESCE(sum(debit)  FILTER (WHERE account_code = '1122'), 0)
      - COALESCE(sum(credit) FILTER (WHERE account_code = '1122'), 0) AS ar_gl,
    COALESCE(sum(credit) FILTER (WHERE account_code = '2202'), 0)
      - COALESCE(sum(debit)  FILTER (WHERE account_code = '2202'), 0) AS ap_gl
  FROM e2e_fin_journal
  WHERE entry_id LIKE 'E2E-JE-%'
)
SELECT 13, 'C13_gl_vs_subledger',
       CASE WHEN (SELECT ar_gl FROM gl) = 5500.00 AND (SELECT ap_gl FROM gl) = 3000.00
            THEN 'PASS' ELSE 'FAIL' END,
       format('gl_ar=%s expected=5500.00 gl_ap=%s expected=3000.00',
              (SELECT ar_gl FROM gl), (SELECT ap_gl FROM gl));

-- C14: 上游基础域交叉校验 (若 T-X2-basic 的 party 表存在)
DO $$
DECLARE
  v_exists boolean;
  v_missing integer;
BEGIN
  SELECT to_regclass('public.basic_party') IS NOT NULL INTO v_exists;
  IF NOT v_exists THEN
    INSERT INTO e2e_finance_check (seq, name, status, detail)
    VALUES (14, 'C14_upstream_basic_party', 'SKIP', 'basic_party not found (T-X2-basic not applied)');
    RETURN;
  END IF;

  EXECUTE $q$
    SELECT count(*)
    FROM e2e_fin_party p
    WHERE p.party_id LIKE 'E2E-PTY-%'
      AND NOT EXISTS (
        SELECT 1 FROM basic_party b WHERE b.party_code = p.party_code
      )
  $q$ INTO v_missing;

  INSERT INTO e2e_finance_check (seq, name, status, detail)
  VALUES (14, 'C14_upstream_basic_party',
          CASE WHEN v_missing = 0 THEN 'PASS' ELSE 'FAIL' END,
          format('missing_in_basic_party=%s', v_missing));
END $$;

-- C15: 上游供应销售域交叉校验 (若 T-X2-supply-sales 的销售单表存在)
DO $$
DECLARE
  v_exists boolean;
  v_missing integer;
BEGIN
  SELECT to_regclass('public.supply_sales_order') IS NOT NULL INTO v_exists;
  IF NOT v_exists THEN
    INSERT INTO e2e_finance_check (seq, name, status, detail)
    VALUES (15, 'C15_upstream_sales_order', 'SKIP', 'supply_sales_order not found (T-X2-supply-sales not applied)');
    RETURN;
  END IF;

  EXECUTE $q$
    SELECT count(*)
    FROM e2e_fin_document d
    WHERE d.doc_id LIKE 'E2E-DOC-%'
      AND d.doc_type = 'AR'
      AND NOT EXISTS (
        SELECT 1 FROM supply_sales_order o WHERE o.order_no = d.biz_ref
      )
  $q$ INTO v_missing;

  INSERT INTO e2e_finance_check (seq, name, status, detail)
  VALUES (15, 'C15_upstream_sales_order',
          CASE WHEN v_missing = 0 THEN 'PASS' ELSE 'FAIL' END,
          format('ar_docs_without_sales_order=%s', v_missing));
END $$;

-- -----------------------------------------------------------------------------
-- 5. 输出校验结果
-- -----------------------------------------------------------------------------
\echo '--- T-X3-e2e-finance verify ---'
SELECT seq, name, status, detail
FROM e2e_finance_check
ORDER BY seq;

-- 汇总
\echo '--- summary ---'
SELECT
  count(*) FILTER (WHERE status = 'PASS') AS pass,
  count(*) FILTER (WHERE status = 'FAIL') AS fail,
  count(*) FILTER (WHERE status = 'SKIP') AS skip,
  count(*)                                AS total
FROM e2e_finance_check;

-- 任一 FAIL 则整体失败
DO $$
DECLARE
  v_fail integer;
  v_msg  text;
BEGIN
  SELECT count(*) INTO v_fail FROM e2e_finance_check WHERE status = 'FAIL';
  IF v_fail > 0 THEN
    SELECT string_agg(format('%s(%s)', name, detail), '; ')
      INTO v_msg
      FROM e2e_finance_check
     WHERE status = 'FAIL';
    RAISE EXCEPTION 'T-X3-e2e-finance FAILED: % check(s) failed: %', v_fail, v_msg;
  END IF;
END $$;

COMMIT;

\echo 'VERIFY-PASS: T-X3-e2e-finance'
