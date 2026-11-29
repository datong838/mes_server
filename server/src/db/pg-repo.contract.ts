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
import type { Pool } from 'pg';

/** PgRepo 工厂收到的依赖：只有连接池与服务端时钟，不含业务参数。 */
export interface PgRepoDeps {
  /** 该租户所属分片的连接池（由 db/pool.ts 按 shardId 缓存）。 */
  pool: Pool;
  /** 服务端时钟。created_at 必须用它赋值，禁止用 now() 或调用方传入。 */
  now: () => Date;
}

/** 工厂签名：不给业务输入，只给基础设施依赖。 */
export type PgRepoFactory<TRepo> = (deps: PgRepoDeps) => TRepo;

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
