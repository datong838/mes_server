/**
 * pg-repo.contract.ts —— 装配协议（M3-1b 的唯一真相）。
 *
 * 为什么单独成文件：27 张卡里 22 张要产出 repo 实现。如果只靠卡里一句
 * 「照约定导出」，21 个 worker 会写出 21 种签名，装不上。把协议写成**类型 +
 * 纯函数**，实现与校验共用同一份定义，卡里只引用文件路径。
 *
 * 三层约定：
 *   ① 文件位置：handler 同目录，`<api_id>.pg-repo.ts`
 *   ② 导出名：  `create<ApiCamel>PgRepo`（mold.retire → createMoldRetirePgRepo）
 *   ③ 签名：    `(deps: PgRepoDeps) => <handler 文件里定义的 repo 接口>`
 *
 * deps 的字段分两类，由不同方提供（见 INJECTED_BY_REGISTRY）：
 *   · 时钟/ID 等纯函数 → registry 注入，repo 实现**不要**自己造
 *   · repo / store / 业务集合 → 本协议产出的 PgRepo 提供
 */
import type { Pool, PoolClient } from 'pg';

/** PgRepo 工厂收到的依赖：只有连接池与服务端时钟，不含业务参数。 */
export interface PgRepoDeps {
  /** 该租户所属分片的连接池（由 db/pool.ts 按 shardId 缓存）。 */
  pool: Pool;
  /**
   * 会话租户。**必须来自会话**（登录态解析出来的 tenantId），不得从请求 body 取，
   * 否则越权：body 里的 tenantId 是客户端可伪造的。
   * records_data 的每一行都带它，跨租户读不到。
   */
  tenantId: string;
  /** 服务端时钟。created_at 必须用它赋值，禁止用 now() 或调用方传入。 */
  now: () => Date;
}

/** 工厂签名：不给业务输入，只给基础设施依赖。 */
export type PgRepoFactory<TRepo> = (deps: PgRepoDeps) => TRepo;

/**
 * 让「实现是否满足 handler 的 repo 接口」变成**编译期**错误，而不是运行到才 undefined。
 *
 * 卡里的写法（推荐，类型不匹配会在 tsc 阶段报错）：
 *
 * ```ts
 * export const createMoldRetirePgRepo = definePgRepo<MoldRetireRepo>((deps) => ({ ... }));
 * ```
 *
 * 等价于给工厂加 `: PgRepoFactory<MoldRetireRepo>` 标注，但错误信息更直观：
 * 缺方法时会直接指出「Property 'save' is missing」。
 */
export function definePgRepo<TRepo>(factory: PgRepoFactory<TRepo>): PgRepoFactory<TRepo> {
  return factory;
}

/**
 * 事务边界。聚合提交类方法（`commit(DisposeCommitUnit)` 等）在一个事务里写多个实体，
 * 必须用它包起来，否则部分成功会让版本与回执不一致。
 *
 * - 成功 → COMMIT，返回 fn 的结果
 * - 抛错 → ROLLBACK 后原样抛出（保留原始错误，不包装）
 * - 无论成败都 release 连接；rollback 自身失败也不吞掉原始错误
 *
 * 注意：`fn` 里拿到的 client 就是连接池借出的那条，**不要**在 fn 内再 pool.query，
 * 否则语句会跑在事务之外。
 */
export async function withTx<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  options: { isolation?: 'read committed' | 'repeatable read' | 'serializable' } = {},
): Promise<T> {
  const client = await pool.connect();
  let depth = 0;
  try {
    if (options.isolation) {
      await client.query(`begin isolation level ${options.isolation}`);
    } else {
      await client.query('begin');
    }
    depth = 1;
    const result = await fn(client);
    await client.query('commit');
    depth = 0;
    return result;
  } catch (error) {
    if (depth === 1) {
      try {
        await client.query('rollback');
      } catch {
        // rollback 失败不覆盖原始错误：原始错误才是根因
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * PgRepo 抛出的错误。带 `code` 字段，HTTP 层会按业务码映射状态
 * （`*_NOT_FOUND`→404、`VERSION_CONFLICT`/`*_CONFLICT`→409、`*_INVALID`→400）。
 *
 * **纪律**：业务结果必须用返回值表达（现有接口的 CAS 都是 `Promise<boolean|Record|undefined>`），
 * 只有「调用方无法继续」的基础设施/契约破坏才抛异常。把「版本冲突」做成异常会让
 * handler 的 result 分支永远走不到。
 */
export class PgRepoError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'PgRepoError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** 常用错误构造器，避免各 repo 手拼 code 字符串（拼错就变成 500）。 */
export const repoErrors = {
  notFound: (entity: string, id: unknown): PgRepoError =>
    new PgRepoError(`${entity.toUpperCase()}_NOT_FOUND`, `${entity} ${String(id)} not found`, { id }),

  versionConflict: (entity: string, id: unknown, expected: unknown, actual: unknown): PgRepoError =>
    new PgRepoError('VERSION_CONFLICT', `${entity} ${String(id)} version conflict`, { id, expected, actual }),

  keyUnresolved: (method: string, reason: string): PgRepoError =>
    new PgRepoError('REPO_KEY_UNRESOLVED', `${method}: cannot resolve record key (${reason})`, { method, reason }),

  unsupported: (what: string): PgRepoError =>
    new PgRepoError('REPO_UNSUPPORTED', `${what} is not supported by this repository`, { what }),
};


/** 编译后（.js）与编译前（.ts）的文件后缀。 */
export const PG_REPO_EXT_TS = '.pg-repo.ts';
export const PG_REPO_EXT_JS = '.pg-repo.js';

/**
 * registry 自己提供的 deps 键 —— 纯函数类。
 * 出现在 manifest.requiredDeps 里时，不算「需要 repo 实现」的依赖。
 */
export const INJECTED_BY_REGISTRY: ReadonlySet<string> = new Set([
  'now', 'clock', 'newId', 'ids', 'idGen',
  // digest 必须全局同一算法：handler 用它对内容做指纹，读的一方也要用同一个
  // 才能比对成功。因此由 registry 统一注入，不允许各 repo 自造。
  'digest',
]);

/**
 * 由 PgRepo 提供的 deps 键 —— 存储类。
 * 这些必须出现在某个 `<api>.pg-repo.ts` 的返回对象上，否则 handler 跑不起来。
 */
export const STORAGE_KEYS: ReadonlySet<string> = new Set([
  'repo', 'repository', 'store', 'ports', 'molds', 'receipts',
  'definitions', 'drafts', 'ruleRevisions', 'idempotency',
  'uomRepository', 'evidenceRepository', 'policyRepository', 'idempotencyStore',
  // 跨域只读网关（查审批/证据/政策），也是存储侧能力，由 PgRepo 提供
  'dependencies',
]);

/** mold.retire → MoldRetire；用于拼导出名。 */
export function apiCamel(apiId: string): string {
  return apiId
    .replace(/[-_]/g, '.')
    .split('.')
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');
}

/** 约定的导出名：create<ApiCamel>PgRepo。 */
export function pgRepoExportName(apiId: string): string {
  return `create${apiCamel(apiId)}PgRepo`;
}

/** 由 handler 文件路径推导 pg-repo 文件路径（.ts 与 .js 两版）。 */
export function pgRepoPathsFromHandler(handlerFile: string): { ts: string; js: string } {
  const base = handlerFile.replace(/\.handler\.ts$/, '');
  return { ts: `${base}${PG_REPO_EXT_TS}`, js: `${base}${PG_REPO_EXT_JS}` };
}

export interface DepsCoverage {
  /** 由 registry 注入的键（纯函数）。 */
  injected: string[];
  /** 必须由 PgRepo 提供的键（存储）。 */
  storage: string[];
  /** 两边都没覆盖的键 —— 这是装配漏洞，handler 运行到就会 undefined。 */
  unclassified: string[];
}

/**
 * 判定一组 deps 键能否被装配完整。
 * 用于：① 开跑前校验 21 张卡的 requiredDeps；② 实现完成后自检。
 */
export function checkDepsCoverage(requiredDeps: readonly string[]): DepsCoverage {
  const injected: string[] = [];
  const storage: string[] = [];
  const unclassified: string[] = [];
  for (const k of requiredDeps) {
    if (INJECTED_BY_REGISTRY.has(k)) injected.push(k);
    else if (STORAGE_KEYS.has(k)) storage.push(k);
    else unclassified.push(k);
  }
  return { injected, storage, unclassified };
}

/** 单个键的归属；白名单外返回 'unknown'。 */
export function classifyDepsKey(key: string): 'injected' | 'storage' | 'unknown' {
  if (INJECTED_BY_REGISTRY.has(key)) return 'injected';
  if (STORAGE_KEYS.has(key)) return 'storage';
  return 'unknown';
}

export interface DepsWhitelistResult {
  ok: boolean;
  /** 白名单外的键 —— 说明实现自创了协议里没有的依赖名，装配时无人提供。 */
  unknown: string[];
}

/**
 * 封闭校验：一个 PgRepo 实际提供的 deps 键，必须全部落在白名单内。
 *
 * 为什么需要：`checkDepsCoverage` 校验的是「manifest 要求的键有没有人认领」，
 * 而这里校验的是反方向——「实现有没有自创键」。自创键不会报错，只会让 handler
 * 拿不到某个依赖（undefined），或让 registry 注入一个同名的纯函数把它覆盖掉。
 *
 * 用法（起服自检或 repo 单测里）：
 * ```ts
 * const repo = createXPgRepo(deps);
 * assertDepsWhitelist(repo, 'mold.retire');
 * ```
 */
export function assertDepsWhitelist(provided: object, label: string): DepsWhitelistResult {
  const unknown = Object.keys(provided).filter((k) => classifyDepsKey(k) === 'unknown');
  if (unknown.length > 0) {
    throw new Error(
      `${label}: deps 含白名单外的键 [${unknown.join(', ')}]；` +
        `请改成 STORAGE_KEYS 里的名字，或把新键加进 pg-repo.contract.ts 并说明谁提供`,
    );
  }
  return { ok: unknown.length === 0, unknown };
}
