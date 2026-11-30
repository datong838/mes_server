-- T-G3-shard-guard: tenant_write_fence 本地共享行锁
-- 正式写事务必须先执行本语句，取得共享行锁后才允许写分片。
-- 依赖 T-G3-shard-control 提供的 tenant_route / tenant_write_fence 表。
--
-- 参数: $1 = tenant_id (来自认证上下文, 不接受调用方自报)
-- 返回: tenant_id, state, epoch, owner_node_id
-- 语义:
--   * FOR SHARE 保证同一租户的写事务与 fence 状态变更(升级/阻塞)互斥;
--   * 不依赖 HTTP 路由缓存, 也不依赖墙钟 TTL, 判定完全基于行内 epoch/state;
--   * 若行不存在, 调用方必须拒绝写 (FENCE_NOT_FOUND)。

SELECT
    f.tenant_id,
    f.state,
    f.epoch,
    f.owner_node_id
FROM tenant_write_fence AS f
WHERE f.tenant_id = $1
FOR SHARE;

-- 路由查询(只读, 用于解析 shard + epoch):
-- SELECT tenant_id, shard_id, epoch, schema_version
-- FROM tenant_route
-- WHERE tenant_id = $1;
