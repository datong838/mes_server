-- 0027_demand_pool_wlmz_index.sql —— 需求列表（正向需求行）物料名称回查表达式索引
--
-- 谁在查：production/demand-pool 主查询（src/page/order-production.page.ts）
--   ... left join records_data w
--         on w.tenant_id = $1 and w.kind = 'legacy.full.wlmz'
--        and btrim(w.doc->>'wlxh') = nr.cp
--   用途：给每条需求行带出物料名称 wlmc。
--
-- 为什么现有索引不够：
--   主键是 (tenant_id, kind, key)，key 是对象 id，不是物料型号 wlxh；
--   wlmz 只有 905 行，但连接条件是 btrim(doc->>'wlxh') 表达式，
--   执行计划走了嵌套循环 rows=8734 loops=8734（每行扫一遍 wlmz），主查询 1285ms。
--   表达式索引把等值匹配变成索引精确命中（rows=1 loops=8734），实测 1285ms→31ms（41 倍）。
--
-- 为什么是部分索引：只索引 kind='legacy.full.wlmz' 的行，不给 records_data
--   其余 150 万行 JSONB 文档建无用条目（索引也是维护成本，参见 0004 的口径）。
--
-- 幂等：if not exists，可重复执行。
-- 注意：迁移由 applyDir 在事务内整文件执行，这里用普通 CREATE INDEX（不用 CONCURRENTLY，
--       PG 不允许事务内 CONCURRENTLY）；与手工 CONCURRENTLY 建出的索引定义完全一致。
-- 回滚（手工）：drop index if exists idx_records_wlmz_wlxh;

CREATE INDEX IF NOT EXISTS idx_records_wlmz_wlxh
    ON records_data (tenant_id, btrim(doc->>'wlxh'))
    WHERE kind = 'legacy.full.wlmz';
