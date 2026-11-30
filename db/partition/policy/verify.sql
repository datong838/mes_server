-- T-G3-partition-policy-store verify
-- 按租户核对：164 表均有策略行、mode 合法、跨租户同表策略互不覆盖。
-- 任一断言失败即抛出异常，G1 不过。

-- 0) 基础：seed 清单必须恰好 164 张表
DO $$
DECLARE
    v_cnt INTEGER;
BEGIN
    SELECT COUNT(*) INTO v_cnt FROM partition_policy_seed_tables;
    IF v_cnt <> 164 THEN
        RAISE EXCEPTION 'G1 FAIL: seed table list expected 164, got %', v_cnt;
    END IF;
END $$;

-- 1) 每个租户都必须有 164 行策略，且与 seed 清单一一对应
DO $$
DECLARE
    r RECORD;
    v_cnt INTEGER;
BEGIN
    FOR r IN SELECT DISTINCT tenant_id FROM partition_policy LOOP
        SELECT COUNT(*) INTO v_cnt
        FROM partition_policy p
        JOIN partition_policy_seed_tables s ON s.table_name = p.table_name
        WHERE p.tenant_id = r.tenant_id;
        IF v_cnt <> 164 THEN
            RAISE EXCEPTION 'G1 FAIL: tenant % has % policy rows, expected 164',
                r.tenant_id, v_cnt;
        END IF;
    END LOOP;
END $$;

-- 2) mode 必须合法（NONE / YEAR / MONTH），且与 effective_from / route_key 自洽
DO $$
DECLARE
    v_bad INTEGER;
BEGIN
    SELECT COUNT(*) INTO v_bad
    FROM partition_policy
    WHERE mode NOT IN ('NONE', 'YEAR', 'MONTH')
       OR (mode = 'NONE' AND (effective_from IS NOT NULL OR route_key IS NOT NULL))
       OR (mode IN ('YEAR', 'MONTH') AND (effective_from IS NULL OR route_key IS NULL));
    IF v_bad > 0 THEN
        RAISE EXCEPTION 'G1 FAIL: % rows with illegal mode/effective_from/route_key', v_bad;
    END IF;
END $$;

-- 3) status 必须合法
DO $$
DECLARE
    v_bad INTEGER;
BEGIN
    SELECT COUNT(*) INTO v_bad
    FROM partition_policy
    WHERE status NOT IN ('active', 'inactive');
    IF v_bad > 0 THEN
        RAISE EXCEPTION 'G1 FAIL: % rows with illegal status', v_bad;
    END IF;
END $$;

-- 4) 审计列必须非空
DO $$
DECLARE
    v_bad INTEGER;
BEGIN
    SELECT COUNT(*) INTO v_bad
    FROM partition_policy
    WHERE created_by IS NULL OR created_at IS NULL
       OR updated_by IS NULL OR updated_at IS NULL;
    IF v_bad > 0 THEN
        RAISE EXCEPTION 'G1 FAIL: % rows with missing audit columns', v_bad;
    END IF;
END $$;

-- 5) 跨租户隔离硬验收：
--    seed 两个租户 A=旭德铝制品, B=另一公司，同表 t_001 均 NONE；
--    在 A 把 t_001 改为 active MONTH 2028-01 后，
--    逐字段断言 B 的 t_001 完全未变（mode/effective_from/route_key/status/审计）。
DO $$
DECLARE
    v_a_before RECORD;
    v_b_before RECORD;
    v_b_after  RECORD;
    v_a_after  RECORD;
BEGIN
    -- 前置：两租户同表初始均为 NONE
    SELECT * INTO v_a_before FROM partition_policy
        WHERE tenant_id = 'xude-aluminum' AND table_name = 't_001';
    SELECT * INTO v_b_before FROM partition_policy
        WHERE tenant_id = 'other-company' AND table_name = 't_001';

    IF v_a_before.mode <> 'NONE' OR v_b_before.mode <> 'NONE' THEN
        RAISE EXCEPTION 'G1 FAIL: precondition violated, t_001 must be NONE for both tenants';
    END IF;

    -- 在 A 上执行变更（模拟接口写入，仅命中 A 的行）
    UPDATE partition_policy
    SET mode           = 'MONTH',
        effective_from = DATE '2028-01-01',
        route_key      = 'created_at',
        status         = 'active',
        updated_by     = 'verify',
        updated_at     = CURRENT_TIMESTAMP
    WHERE tenant_id = 'xude-aluminum' AND table_name = 't_001';

    -- 断言 A 已变更
    SELECT * INTO v_a_after FROM partition_policy
        WHERE tenant_id = 'xude-aluminum' AND table_name = 't_001';
    IF v_a_after.mode <> 'MONTH'
       OR v_a_after.effective_from <> DATE '2028-01-01'
       OR v_a_after.route_key <> 'created_at' THEN
        RAISE EXCEPTION 'G1 FAIL: tenant A t_001 update not applied';
    END IF;

    -- 断言 B 逐字段完全未变
    SELECT * INTO v_b_after FROM partition_policy
        WHERE tenant_id = 'other-company' AND table_name = 't_001';
    IF v_b_after.mode IS DISTINCT FROM v_b_before.mode
       OR v_b_after.effective_from IS DISTINCT FROM v_b_before.effective_from
       OR v_b_after.route_key IS DISTINCT FROM v_b_before.route_key
       OR v_b_after.status IS DISTINCT FROM v_b_before.status
       OR v_b_after.created_by IS DISTINCT FROM v_b_before.created_by
       OR v_b_after.created_at IS DISTINCT FROM v_b_before.created_at
       OR v_b_after.updated_by IS DISTINCT FROM v_b_before.updated_by
       OR v_b_after.updated_at IS DISTINCT FROM v_b_before.updated_at THEN
        RAISE EXCEPTION 'G1 FAIL: cross-tenant write-through detected on t_001';
    END IF;
END $$;

-- 6) 主键唯一性：同一 (tenant_id, table_name) 不得重复
DO $$
DECLARE
    v_dup INTEGER;
BEGIN
    SELECT COUNT(*) INTO v_dup FROM (
        SELECT tenant_id, table_name, COUNT(*) AS c
        FROM partition_policy
        GROUP BY tenant_id, table_name
        HAVING COUNT(*) > 1
    ) d;
    IF v_dup > 0 THEN
        RAISE EXCEPTION 'G1 FAIL: % duplicated (tenant_id, table_name) keys', v_dup;
    END IF;
END $$;

SELECT 'VERIFY-PASS: partition policy store verified' AS result;
