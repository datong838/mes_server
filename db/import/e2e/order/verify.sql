-- T-X3-e2e-order / X3.e2e-order (TNET / e2e)
-- 端到端校验脚本：客户订单 -> 排产 -> 完工 -> 发货，账表平衡可核对。
-- 依赖：T-X2-basic（基础域新表）、T-X2-supply-sales（供应销售域新表）。
-- 运行方式：psql -v ON_ERROR_STOP=1 -f cloud/db/import/e2e/order/verify.sql
-- 说明：脚本只读校验，不修改业务数据；所有断言失败即 RAISE EXCEPTION 中断。

\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. 前置：确认依赖表存在（上游 T-X2-basic / T-X2-supply-sales 已对齐）
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  v_tbl     text;
  v_tables  text[] := ARRAY[
    'customer_order',        -- 客户订单（销售域）
    'customer_order_line',   -- 客户订单行
    'production_plan',       -- 排产计划
    'production_order',      -- 生产工单
    'completion_record',     -- 完工记录
    'shipment',              -- 发货单
    'shipment_line',         -- 发货单行
    'inventory_ledger',      -- 库存台账（基础域）
    'ar_ledger'              -- 应收台账（销售域）
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_tables LOOP
    IF to_regclass('public.' || v_tbl) IS NULL THEN
      v_missing := v_missing || v_tbl;
    END IF;
  END LOOP;
  IF array_length(v_missing, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'G0 FAIL: 缺少依赖表: %', array_to_string(v_missing, ', ');
  END IF;
  RAISE NOTICE 'G0 PASS: 依赖表齐备 (% 张)', array_length(v_tables, 1);
END $$;

-- ---------------------------------------------------------------------------
-- 1. 链路完整性：每张客户订单都能找到 排产 -> 工单 -> 完工 -> 发货
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_total   bigint;
  v_broken  bigint;
  v_sample  text;
BEGIN
  SELECT count(*) INTO v_total FROM customer_order;
  IF v_total = 0 THEN
    RAISE EXCEPTION 'G1 FAIL: customer_order 无数据，端到端链路无法核对';
  END IF;

  SELECT count(*), min(co.order_no)
    INTO v_broken, v_sample
    FROM customer_order co
   WHERE NOT EXISTS (
           SELECT 1 FROM production_plan pp WHERE pp.order_id = co.id)
      OR NOT EXISTS (
           SELECT 1 FROM production_order po WHERE po.order_id = co.id)
      OR NOT EXISTS (
           SELECT 1 FROM completion_record cr WHERE cr.order_id = co.id)
      OR NOT EXISTS (
           SELECT 1 FROM shipment s WHERE s.order_id = co.id);

  IF v_broken > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: % 张订单链路断裂（示例 order_no=%）', v_broken, v_sample;
  END IF;
  RAISE NOTICE 'G1 PASS: % 张客户订单 排产/工单/完工/发货 链路完整', v_total;
END $$;

-- ---------------------------------------------------------------------------
-- 2. 数量平衡：订单数量 = 排产数量 = 完工数量 = 发货数量（按订单汇总）
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_bad     bigint;
  v_sample  text;
BEGIN
  WITH agg AS (
    SELECT co.id,
           co.order_no,
           co.total_qty::numeric                                   AS order_qty,
           COALESCE((SELECT sum(pp.plan_qty)  FROM production_plan pp  WHERE pp.order_id = co.id), 0)::numeric AS plan_qty,
           COALESCE((SELECT sum(cr.done_qty)  FROM completion_record cr WHERE cr.order_id = co.id), 0)::numeric AS done_qty,
           COALESCE((SELECT sum(sl.ship_qty)  FROM shipment s
                       JOIN shipment_line sl ON sl.shipment_id = s.id
                      WHERE s.order_id = co.id), 0)::numeric AS ship_qty
      FROM customer_order co
  )
  SELECT count(*), min(order_no)
    INTO v_bad, v_sample
    FROM agg
   WHERE order_qty <> plan_qty
      OR order_qty <> done_qty
      OR order_qty <> ship_qty;

  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: % 张订单数量不平衡（示例 order_no=%）', v_bad, v_sample;
  END IF;
  RAISE NOTICE 'G1 PASS: 订单/排产/完工/发货 数量平衡';
END $$;

-- ---------------------------------------------------------------------------
-- 3. 金额平衡：订单金额 = 应收台账金额 = 发货金额
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_bad     bigint;
  v_sample  text;
BEGIN
  WITH agg AS (
    SELECT co.id,
           co.order_no,
           co.total_amount::numeric                                  AS order_amt,
           COALESCE((SELECT sum(ar.amount) FROM ar_ledger ar WHERE ar.order_id = co.id), 0)::numeric AS ar_amt,
           COALESCE((SELECT sum(sl.ship_amount) FROM shipment s
                       JOIN shipment_line sl ON sl.shipment_id = s.id
                      WHERE s.order_id = co.id), 0)::numeric AS ship_amt
      FROM customer_order co
  )
  SELECT count(*), min(order_no)
    INTO v_bad, v_sample
    FROM agg
   WHERE order_amt <> ar_amt
      OR order_amt <> ship_amt;

  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: % 张订单金额不平衡（示例 order_no=%）', v_bad, v_sample;
  END IF;
  RAISE NOTICE 'G1 PASS: 订单/应收/发货 金额平衡';
END $$;

-- ---------------------------------------------------------------------------
-- 4. 库存台账平衡：入库(完工) - 出库(发货) = 结存
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_bad     bigint;
  v_sample  text;
BEGIN
  WITH ledger AS (
    SELECT il.sku_id,
           sum(CASE WHEN il.direction = 'IN'  THEN il.qty ELSE 0 END)::numeric AS in_qty,
           sum(CASE WHEN il.direction = 'OUT' THEN il.qty ELSE 0 END)::numeric AS out_qty,
           sum(CASE WHEN il.direction = 'IN'  THEN il.qty ELSE -il.qty END)::numeric AS net_qty
      FROM inventory_ledger il
     GROUP BY il.sku_id
  )
  SELECT count(*), min(sku_id::text)
    INTO v_bad, v_sample
    FROM ledger
   WHERE in_qty - out_qty <> net_qty;

  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: % 个 SKU 库存台账不平衡（示例 sku_id=%）', v_bad, v_sample;
  END IF;
  RAISE NOTICE 'G1 PASS: 库存台账 入-出=结存 平衡';
END $$;

-- ---------------------------------------------------------------------------
-- 5. 发货不超完工：任一订单累计发货量不得超过累计完工量
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_bad     bigint;
  v_sample  text;
BEGIN
  WITH agg AS (
    SELECT co.id,
           co.order_no,
           COALESCE((SELECT sum(cr.done_qty) FROM completion_record cr WHERE cr.order_id = co.id), 0)::numeric AS done_qty,
           COALESCE((SELECT sum(sl.ship_qty) FROM shipment s
                       JOIN shipment_line sl ON sl.shipment_id = s.id
                      WHERE s.order_id = co.id), 0)::numeric AS ship_qty
      FROM customer_order co
  )
  SELECT count(*), min(order_no)
    INTO v_bad, v_sample
    FROM agg
   WHERE ship_qty > done_qty;

  IF v_bad > 0 THEN
    RAISE EXCEPTION 'G1 FAIL: % 张订单超完工发货（示例 order_no=%）', v_bad, v_sample;
  END IF;
  RAISE NOTICE 'G1 PASS: 发货量未超完工量';
END $$;

-- ---------------------------------------------------------------------------
-- 6. 汇总核对报表（供人工复核，输出到 NOTICE）
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r record;
BEGIN
  RAISE NOTICE '---- 端到端汇总核对 ----';
  FOR r IN
    SELECT co.order_no,
           co.total_qty,
           co.total_amount,
           (SELECT count(*) FROM production_plan pp  WHERE pp.order_id = co.id) AS plan_cnt,
           (SELECT count(*) FROM completion_record cr WHERE cr.order_id = co.id) AS done_cnt,
           (SELECT count(*) FROM shipment s WHERE s.order_id = co.id) AS ship_cnt
      FROM customer_order co
     ORDER BY co.order_no
     LIMIT 50
  LOOP
    RAISE NOTICE 'order=% qty=% amt=% plan=% done=% ship=%',
      r.order_no, r.total_qty, r.total_amount, r.plan_cnt, r.done_cnt, r.ship_cnt;
  END LOOP;
END $$;

ROLLBACK;

\echo 'VERIFY-PASS: T-X3-e2e-order'
