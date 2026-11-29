/**
 * pool.ts —— 按分片缓存连接池 + 自证（sr-02）。
 *
 * 为什么不能是单例：横向扩展后每个租户在**不同物理库**。一个全局 Pool 等于把
 * 「分片」这件事作废——所有租户都会写进同一个库。
 *
 * 两条纪律：
 *   ① **按 shardId 缓存**，同一分片复用同一个池（否则每个请求建池，连接数爆炸）
 *   ② **自证**：连上后先读 `local_shard_identity`，与期望 shardId 不符就拒绝使用
 *      —— 配置写错、连到别的分片，是分片系统最危险的静默故障（写进别人的库）
 */
import { Pool } from 'pg';
import type { ResolvedRoute } from './router.js';

export interface ShardPoolOptions {
  /** 数据库用户（默认取 MES_PG_USER，再退到 mrpmes）。 */
  user?: string;
  /** 密码（trust 环境可为空）。 */
  password?: string;
  /** 注入工厂：测试可替换。 */
  poolFactory?: (config: { host: string; port: number; database: string; user: string; password?: string }) => Pool;
  /** 单池最大连接数。 */
  max?: number;
}

export interface ShardPoolRegistry {
  /** 取（或建）某分片的池；首次建池时会自证。 */
  getFor(route: Pick<ResolvedRoute, 'shardId' | 'host' | 'port' | 'dbName'>): Promise<Pool>;
  /** 已缓存的分片。 */
  shardIds(): string[];
  /** 关闭全部池（测试/进程退出用）。 */
  closeAll(): Promise<void>;
}

export class ShardIdentityError extends Error {
  readonly expected: string;
  readonly actual: string;

  constructor(expected: string, actual: string) {
    super(`shard identity mismatch: connected to "${actual}", expected "${expected}"`);
    this.name = 'ShardIdentityError';
    this.expected = expected;
    this.actual = actual;
  }
}

/** 自证：读分片本地身份表，不符即抛。 */
export async function assertShardIdentity(pool: Pool, expectedShardId: string): Promise<void> {
  const r = await pool.query('select shard_id from local_shard_identity limit 1');
  const row = r.rows[0] as { shard_id: string } | undefined;
  const actual = row?.shard_id ?? '<empty>';
  if (actual !== expectedShardId) {
    throw new ShardIdentityError(expectedShardId, actual);
  }
}

export function createShardPoolRegistry(options: ShardPoolOptions = {}): ShardPoolRegistry {
  const user = options.user ?? process.env.MES_PG_USER ?? 'mrpmes';
  const password = options.password ?? process.env.MES_PG_PASSWORD;
  const max = options.max ?? 10;
  const factory = options.poolFactory
    ?? ((cfg) => new Pool({
      host: cfg.host,
      port: cfg.port,
      database: cfg.database,
      user: cfg.user,
      ...(cfg.password === undefined ? {} : { password: cfg.password }),
      max,
    }));

  const pools = new Map<string, Pool>();

  return {
    async getFor(route): Promise<Pool> {
      const cached = pools.get(route.shardId);
      if (cached !== undefined) return cached;

      const pool = factory({
        host: route.host,
        port: route.port,
        database: route.dbName,
        user,
        ...(password === undefined ? {} : { password }),
      });
      try {
        // 先自证再入缓存：连错库时不能让这个池被复用
        await assertShardIdentity(pool, route.shardId);
      } catch (error) {
        await pool.end().catch(() => undefined);
        throw error;
      }
      pools.set(route.shardId, pool);
      return pool;
    },

    shardIds(): string[] {
      return [...pools.keys()];
    },

    async closeAll(): Promise<void> {
      const all = [...pools.values()];
      pools.clear();
      await Promise.all(all.map((p) => p.end().catch(() => undefined)));
    },
  };
}
