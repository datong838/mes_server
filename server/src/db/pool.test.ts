/**
 * pool.test.ts —— 分片连接池的真库门禁（sr-02）。
 *
 * 四件事必须成立：
 *   ① 同一 shardId 复用同一个池（否则每请求建池，连接数爆炸）
 *   ② 不同分片拿到不同的池，且各自读到自己分片的身份
 *   ③ **连错库立刻失败**（自证），不能把 A 分片的池当 B 分片用
 *   ④ 连不上时报错，不静默降级
 */
import { afterAll, describe, expect, it } from 'vitest';
import { assertShardIdentity, createShardPoolRegistry, ShardIdentityError } from './pool.js';

const DB1 = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const u = new URL(DB1);
const HOST = u.hostname;
const PORT = Number(u.port || 5432);
const DB_NAME = u.pathname.replace(/^\//, '');
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[pool.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const registry = createShardPoolRegistry({
  user: decodeURIComponent(u.username) || 'mrpmes',
  ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
  max: 2,
});

const route = (shardId: string, dbName: string) => ({ shardId, host: HOST, port: PORT, dbName });

describe('分片连接池（真库）', () => {
  afterAll(async () => {
    await registry.closeAll();
  });

  it('同一 shardId 复用同一个池', async () => {
    const a = await registry.getFor(route('shard-01-test', 'mes_shard_01_test'));
    const b = await registry.getFor(route('shard-01-test', 'mes_shard_01_test'));
    expect(a).toBe(b);
  });

  it('两个分片拿到两个池，各自读到自己分片的身份', async () => {
    const p1 = await registry.getFor(route('shard-01-test', 'mes_shard_01_test'));
    const p2 = await registry.getFor(route('shard-02-test', 'mes_shard_02_test'));
    expect(p1).not.toBe(p2);

    const r1 = await p1.query('select shard_id from local_shard_identity limit 1');
    const r2 = await p2.query('select shard_id from local_shard_identity limit 1');
    expect((r1.rows[0] as { shard_id: string }).shard_id).toBe('shard-01-test');
    expect((r2.rows[0] as { shard_id: string }).shard_id).toBe('shard-02-test');
  });

  it('连错库：期望 shard-02 但库是 shard-01 → ShardIdentityError', async () => {
    const fresh = createShardPoolRegistry({
      user: decodeURIComponent(u.username) || 'mrpmes',
      max: 1,
    });
    try {
      await expect(fresh.getFor(route('shard-02-test', 'mes_shard_01_test')))
        .rejects.toBeInstanceOf(ShardIdentityError);
      // 失败的池不得进缓存
      expect(fresh.shardIds()).toEqual([]);
    } finally {
      await fresh.closeAll();
    }
  });

  it('连不上时报错（不静默降级）', async () => {
    const fresh = createShardPoolRegistry({ user: 'mrpmes', max: 1 });
    try {
      await expect(fresh.getFor({ shardId: 'shard-x', host: '127.0.0.1', port: 1, dbName: 'nope' }))
        .rejects.toBeInstanceOf(Error);
    } finally {
      await fresh.closeAll();
    }
  });

  it('assertShardIdentity 单独可用（供起服自检）', async () => {
    const p = await registry.getFor(route('shard-01-test', 'mes_shard_01_test'));
    await expect(assertShardIdentity(p, 'shard-01-test')).resolves.toBeUndefined();
    await expect(assertShardIdentity(p, 'shard-02-test')).rejects.toBeInstanceOf(ShardIdentityError);
  });
});
