-- T-X3-e2e-opening : 期初建账(库存/应付/期间) 端到端校验脚本
-- 目标: 在真实数据上跑通期初建账，并核对账表平衡。
-- 依赖: T-X2-basic 基础域新表, T-X2-supply-sales 供应销售域新表
-- 用法: psql -v ON_ERROR_STOP=1 -f verify.sql
-- 说明: 全部校验以断言方式执行，任一断言失败即整体失败(ON_ERROR_STOP)。

\set ON_ERROR_STOP on
\echo '=== T-X3-e2e-opening verify start ==='

-- ---------------------------------------------------------------------------
-- 0. 前置: 依赖表存在性检查
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  v_tbl     text;
  v_tables  text[] := ARRAY[
    'bas_warehouse',
    'bas_material',
    'bas_supplier',
    'bas_period',
    'inv_stock_balance',
    'inv_stock_txn',
    'pur_payable',
    'pur_payable_txn',
    'e2e_opening_batch',
    'e2e_opening_stock_line',
    'e2e_opening_payable_line'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_tables LOOP
    IF to_regclass(v_tbl) IS NULL THEN
      v_missing := v_missing || v_tbl;
    END IF;
  END LOOP;
  IF array_length(v_missing, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'G0 FAIL: 缺少依赖表: %', array_to_string(v_missing, ', ');
  END IF;
  RAISE NOTICE 'G0 PASS: 依赖表齐全 (% 张)', array_length(v_tables, 1);
END $$;

-- ---------------------------------------------------------------------------
-- 1. 期初批次: 每个批次必须处于已过账状态且期间已开启
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_bad int;
BEGIN
  SELECT count(*) INTO v_bad
  FROM e2e_opening_batch b
  WHERE b.status <> 'POSTED'
     OR b.posted_at IS NULL;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: 存在 % 个未过账的期初批次', v_bad;
  END IF;

  SELECT count(*) INTO v_bad
  FROM e2e_opening_batch b
  JOIN bas_period p ON p.period_code = b.period_code
  WHERE p.status <> 'OPEN';
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: 存在 % 个批次落在非开启期间', v_bad;
  END IF;
  RAISE NOTICE 'G1 PASS: 期初批次均已过账且期间开启';
END $$;

-- ---------------------------------------------------------------------------
-- 2. 库存期初: 明细行合计 == 批次头合计 == 库存余额表期初
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_bad int;
BEGIN
  -- 2.1 明细行金额 = 数量 * 单价 (允许 0.01 舍入)
  SELECT count(*) INTO v_bad
  FROM e2e_opening_stock_line l
  WHERE abs(l.amount - round(l.qty * l.unit_price, 2)) > 0.01;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: 库存期初明细 % 行金额与数量*单价不符', v_bad;
  END IF;

  -- 2.2 批次头合计 == 明细行合计
  SELECT count(*) INTO v_bad
  FROM e2e_opening_batch b
  JOIN (
    SELECT batch_id, sum(amount) AS line_amount, sum(qty) AS line_qty
    FROM e2e_opening_stock_line
    GROUP BY batch_id
  ) s ON s.batch_id = b.batch_id
  WHERE abs(b.stock_amount - s.line_amount) > 0.01
     OR abs(b.stock_qty - s.line_qty) > 0.0001;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: % 个批次库存头合计与明细不符', v_bad;
  END IF;

  -- 2.3 库存余额表期初 == 明细行合计 (按仓库+物料)
  SELECT count(*) INTO v_bad
  FROM (
    SELECT warehouse_id, material_id, sum(qty) AS qty, sum(amount) AS amount
    FROM e2e_opening_stock_line
    GROUP BY warehouse_id, material_id
  ) l
  FULL JOIN (
    SELECT warehouse_id, material_id, opening_qty AS qty, opening_amount AS amount
    FROM inv_stock_balance
  ) s ON s.warehouse_id = l.warehouse_id AND s.material_id = l.material_id
  WHERE coalesce(l.qty, 0) <> coalesce(s.qty, 0)
     OR abs(coalesce(l.amount, 0) - coalesce(s.amount, 0)) > 0.01;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: % 组库存期初与库存余额表不一致', v_bad;
  END IF;
  RAISE NOTICE 'G1 PASS: 库存期初 明细/头/余额 三方一致';
END $$;

-- ---------------------------------------------------------------------------
-- 3. 应付期初: 明细行合计 == 批次头合计 == 应付台账期初
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_bad int;
BEGIN
  -- 3.1 明细行金额 = 原币金额 * 汇率 (允许 0.01 舍入)
  SELECT count(*) INTO v_bad
  FROM e2e_opening_payable_line l
  WHERE abs(l.amount - round(l.amount_fc * l.exchange_rate, 2)) > 0.01;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: 应付期初明细 % 行金额与外币*汇率不符', v_bad;
  END IF;

  -- 3.2 批次头合计 == 明细行合计
  SELECT count(*) INTO v_bad
  FROM e2e_opening_batch b
  JOIN (
    SELECT batch_id, sum(amount) AS line_amount
    FROM e2e_opening_payable_line
    GROUP BY batch_id
  ) s ON s.batch_id = b.batch_id
  WHERE abs(b.payable_amount - s.line_amount) > 0.01;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: % 个批次应付头合计与明细不符', v_bad;
  END IF;

  -- 3.3 应付台账期初 == 明细行合计 (按供应商)
  SELECT count(*) INTO v_bad
  FROM (
    SELECT supplier_id, sum(amount) AS amount
    FROM e2e_opening_payable_line
    GROUP BY supplier_id
  ) l
  FULL JOIN (
    SELECT supplier_id, opening_amount AS amount
    FROM pur_payable
  ) s ON s.supplier_id = l.supplier_id
  WHERE abs(coalesce(l.amount, 0) - coalesce(s.amount, 0)) > 0.01;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: % 个供应商应付期初与应付台账不一致', v_bad;
  END IF;
  RAISE NOTICE 'G1 PASS: 应付期初 明细/头/台账 三方一致';
END $$;

-- ---------------------------------------------------------------------------
-- 4. 账表平衡: 借贷平衡 (期初资产 = 期初负债 + 期初权益)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_stock   numeric(18,2);
  v_payable numeric(18,2);
  v_equity  numeric(18,2);
  v_diff    numeric(18,2);
BEGIN
  SELECT coalesce(sum(opening_amount), 0) INTO v_stock
  FROM inv_stock_balance;

  SELECT coalesce(sum(opening_amount), 0) INTO v_payable
  FROM pur_payable;

  -- 期初权益 = 期初资产 - 期初负债 (由建账凭证回填)
  SELECT coalesce(sum(amount), 0) INTO v_equity
  FROM e2e_opening_batch
  WHERE account_code = 'OPENING_EQUITY';

  v_diff := round(v_stock - v_payable - v_equity, 2);
  IF abs(v_diff) > 0.01 THEN
    RAISE EXCEPTION 'G1 FAIL: 账表不平衡 资产=% 负债=% 权益=% 差额=%',
      v_stock, v_payable, v_equity, v_diff;
  END IF;
  RAISE NOTICE 'G1 PASS: 账表平衡 资产=% 负债=% 权益=%', v_stock, v_payable, v_equity;
END $$;

-- ---------------------------------------------------------------------------
-- 5. 幂等: 同一 (period_code, batch_no) 不得重复过账
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_dup int;
BEGIN
  SELECT count(*) INTO v_dup
  FROM (
    SELECT period_code, batch_no, count(*) AS c
    FROM e2e_opening_batch
    GROUP BY period_code, batch_no
    HAVING count(*) > 1
  ) d;
  IF v_dup > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: 存在 % 组重复期初批次(期间+批次号)', v_dup;
  END IF;
  RAISE NOTICE 'G1 PASS: 期初批次幂等性校验通过';
END $$;

-- ---------------------------------------------------------------------------
-- 6. 库存流水: 期初过账必须生成对应 inv_stock_txn 记录
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_bad int;
BEGIN
  SELECT count(*) INTO v_bad
  FROM e2e_opening_stock_line l
  LEFT JOIN inv_stock_txn t
    ON t.ref_type = 'OPENING'
   AND t.ref_id = l.line_id
  WHERE t.txn_id IS NULL;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: % 条库存期初明细缺少库存流水', v_bad;
  END IF;
  RAISE NOTICE 'G1 PASS: 库存期初流水完整';
END $$;

\echo '=== T-X3-e2e-opening verify PASS ==='
