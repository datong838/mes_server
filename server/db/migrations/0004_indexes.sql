-- 0004_indexes.sql —— 步 9 项③：表达式索引与部分索引（评审 A-1c）
--
-- 背景：A-1c 指出「按业务字段查的」「未投递扫描」两类查询不能只靠主键索引。
-- 这里只建**有调用点**的索引，不预建「以后可能用得上」的（空索引也是维护成本）。
--
-- 每个索引下面写明：谁在查、什么 SQL 形状、为什么主键索引不够。
-- 幂等：全部 if not exists，可重复执行。

BEGIN;

-- ① outbox 待投递扫描（src/db/outbox-pg.ts 的 listReady）
--    SQL: where tenant_id=$1 and status='pending' and available_at<=$2
--         order by available_at asc, created_at asc limit $3
--    0002 里的 outbox_ready_idx 是 (status, available_at)，缺 tenant_id 前缀，
--    多租户时先按 status 扫全部再过滤；且历史行（published/failed）白占索引体积。
--    改为部分索引：只索引 pending 行，且以 (tenant_id, available_at) 对齐排序。
CREATE INDEX IF NOT EXISTS outbox_pending_idx
    ON outbox_data (tenant_id, available_at, created_at)
    WHERE status = 'pending';

-- ② 按业务编码查实体（master.team 的 findTeamByCode 等）
--    SQL: where tenant_id=$1 and kind=$2 and doc->>'code'=$3
--    主键是 (tenant_id, kind, key)，key 是对象 id，不是编码；按 code 查只能全扫该 kind。
--    表达式索引直接索引 doc->>'code'，等值查可用。
--    用部分索引（where doc ? 'code'）避免给没有 code 的 kind 建无用条目。
CREATE INDEX IF NOT EXISTS records_data_code_idx
    ON records_data (tenant_id, kind, ((doc ->> 'code')))
    WHERE doc ? 'code';

-- 不建的两个（写清理由，免得后人以为是漏了）：
--   · (doc->>'version')：CAS 的 where 里虽然有它，但同一条 SQL 已用主键
--     (tenant_id, kind, key) 精确定位到单行，再按主键取行后比较版本即可，
--     额外索引不会被执行计划用到（P0 实测：见 §3.3.9 的 patch SQL）。
--   · 冲销「关联原单」：现在没有按原单号反查的调用点，commitReversal 是事务内写；
--     等 b 卡真出现「按原单查冲销」的查询再加，加的时候一并补这条注释。

COMMIT;
