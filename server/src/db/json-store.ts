/**
 * json-store.ts —— records_data 的读写原语（M3 卡的 js-01）。
 *
 * 为什么要有它：43 条需接库的 api 里，82.6% 的 repo 方法就是「按 key 存取一份 JSON」。
 * 如果每条都自己拼 SQL，会得到 21 套略有差异的实现（尤其是 CAS 与时间戳），
 * 这类差异在并发下就是静默丢更新。所以原语只写一次，repo 只做投影映射。
 *
 * 四条硬规则：
 *   ① 所有读写都带 `tenant_id`（从会话来，不从 body 来），跨租户读不到
 *   ② `created_at` 只在插入时写，`put`/`cas` 一律不改它
 *   ③ **版本只经 `patch` 推进**：`put` 是整条覆盖（K1/K3 用），K2 共享实体
 *      必须用 `patch`（load → 打补丁 → 以 doc.version 为 CAS 键写回），否则会抹掉别的 api 写的字段
 *   ④ 版本不匹配返回 `undefined`，**不重试**——冲突要交给业务层决定（VERSION_CONFLICT）
 *   ⑤ **CAS 键是 doc 里的业务版本**（`doc->>'version'`），不是行计数器：
 *      真实数据里 doc.version 可能是 '3' 而行版本是 1，用行版本会把业务版本写坏
 */
import type { Pool, PoolClient } from 'pg';
import { PgRepoError, repoErrors } from './pg-repo.contract.js';

/** 既能接 Pool 也能接 PoolClient（事务内复用同一条连接）。 */
export type Queryable = Pick<Pool | PoolClient, 'query'>;

export interface JsonStoreDeps {
  db: Queryable;
  /** 会话租户；生产单租户，测试用夹具租户。 */
  tenantId: string;
  /** 服务端时钟：created_at / updated_at 用它，禁止 now()。 */
  now: () => Date;
}

export interface StoredRecord<T> {
  key: string;
  doc: T;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface JsonStore {
  /** 读一条；不存在返回 undefined。 */
  get<T>(kind: string, key: string): Promise<StoredRecord<T> | undefined>;
  /** 整条覆盖（upsert）：不存在则插入 version=1。K1/K3 用；K2 禁用。 */
  put<T>(kind: string, key: string, doc: T): Promise<number>;
  /** 只插入：已存在则抛 RECORD_ALREADY_EXISTS（并发下的「只能建一次」）。 */
  insert<T>(kind: string, key: string, doc: T): Promise<number>;
  /**
   * 比较并交换：**以 doc 里的 `version` 字段为 CAS 键**（业务版本），不是行计数器。
   *
   * 为什么不能用行版本：真实数据里规则定义的 `doc.version='3'`，而它的行版本是 1。
   * 若按行版本比较，CAS 要么永远打空，要么把业务版本写成 2（把 '3' 覆盖掉）。
   * 行版本只作内部修订号（审计/排序），不参与业务判断。
   *
   * 成功返回**新的 doc**（调用方在 apply 里负责把 version 设为新值）；失败 undefined，不重试。
   */
  patch<T>(
    kind: string,
    key: string,
    expectedVersion: string,
    apply: (current: T) => T,
  ): Promise<T | undefined>;
  /** 按 kind 列出（created_at 升序）；limit 可选。 */
  list<T>(kind: string, options?: { limit?: number }): Promise<Array<StoredRecord<T>>>;
  has(kind: string, key: string): Promise<boolean>;
  count(kind: string): Promise<number>;
  /** 删除一条；返回是否真的删了。 */
  remove(kind: string, key: string): Promise<boolean>;
}

interface Row {
  key: string;
  doc: unknown;
  version: string | number;
  created_at: Date;
  updated_at: Date;
}

function toRecord<T>(row: Row): StoredRecord<T> {
  return {
    key: row.key,
    doc: row.doc as T,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 从记录里取出业务主键。
 *
 * K2 的主键字段名在各投影里不统一（`MoldRecord.id` vs `MoldRecord.moldId`），
 * 所以按候选顺序取第一个非空字符串；取不到就显性失败，**不猜**（猜错会把
 * 同一条业务记录写成两个 key，CAS 从此失效）。
 */
export function resolveRecordKey(record: object, candidates: readonly string[]): string {
  const o = record as Record<string, unknown>;
  for (const name of candidates) {
    const v = o[name];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  throw repoErrors.keyUnresolved('resolveRecordKey', `none of [${candidates.join(', ')}] is a non-empty string`);
}

export function createJsonStore(deps: JsonStoreDeps): JsonStore {
  const { db, tenantId, now } = deps;
  const ts = (): Date => now();

  async function get<T>(kind: string, key: string): Promise<StoredRecord<T> | undefined> {
    const r = await db.query(
      `select key, doc, version, created_at, updated_at
         from records_data
        where tenant_id = $1 and kind = $2 and key = $3`,
      [tenantId, kind, key],
    );
    const row = r.rows[0] as Row | undefined;
    return row === undefined ? undefined : toRecord<T>(row);
  }

  async function patch<T>(
    kind: string,
    key: string,
    expectedVersion: string,
    apply: (current: T) => T,
  ): Promise<T | undefined> {
    const current = await get<T>(kind, key);
    if (current === undefined) return undefined;
    // 业务版本字段名自适应（2026-11-29 retireFuture 事故）：
    // handler 冻结契约里有的卡用 version（partitionCapacity 等），有的用
    // rowVersion（retireFuture/submitDraft/sampling_sharing 等）。patch 只认
    // version 时 rowVersion 卡的 CAS 永远 undefined → 全部失败分支。
    // 规则：doc 里有 version 用 version，否则有 rowVersion 用 rowVersion，
    // 两个都没有 = 该行没有可 CAS 的业务版本，显式失败（不猜）。
    const d = current.doc as {
      version?: unknown;
      rowVersion?: unknown;
      revision?: unknown;
    };
    // 版本字段名自适应（2026-11-29 三卡事故）：handler 冻结契约里版本字段有
    // 三种命名——version（partitionCapacity 等数值投影）、rowVersion
    // （retireFuture/submitDraft 等记录行版本）、revision（事件流的顺序号，
    // correctCustodyRecord 等）。按此优先级取第一个存在的；都没有 = 该行
    // 没有可 CAS 的业务版本，显性失败（不猜默认值）。
    const candidates: [string, unknown][] = [
      ['version', d.version],
      ['rowVersion', d.rowVersion],
      ['revision', d.revision],
    ];
    const hit = candidates.find(
      ([, v]) => v !== undefined && v !== null,
    );
    if (hit === undefined) {
      throw new PgRepoError(
        'REPO_KEY_UNRESOLVED',
        `patch(${kind}/${key}): doc has no version/rowVersion/revision to CAS on`,
        { kind, key },
      );
    }
    const field = hit[0];
    const currentVersion = hit[1];
    // 业务版本可能是 string 也可能是 number（bigint 投影），统一按字符串比较
    if (String(currentVersion) !== String(expectedVersion)) return undefined;
    const next = apply(current.doc);
    const r = await db.query(
      `update records_data
          set doc = $4, version = version + 1, updated_at = $5
        where tenant_id = $1 and kind = $2 and key = $3 and (doc->>'${field}') = $6
      returning version`,
      [tenantId, kind, key, JSON.stringify(next), ts(), String(expectedVersion)],
    );
    if (r.rows.length === 0) return undefined;
    return next;
  }

  async function put<T>(kind: string, key: string, doc: T): Promise<number> {
    const t = ts();
    const r = await db.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1, $2, $3, $4, 1, $5, $5)
       on conflict (tenant_id, kind, key) do update
          set doc = excluded.doc,
              version = records_data.version + 1,
              updated_at = excluded.updated_at
       returning version`,
      [tenantId, kind, key, JSON.stringify(doc), t],
    );
    return Number((r.rows[0] as { version: string | number }).version);
  }

  async function insert<T>(kind: string, key: string, doc: T): Promise<number> {
    const t = ts();
    try {
      const r = await db.query(
        `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
         values ($1, $2, $3, $4, 1, $5, $5)
         returning version`,
        [tenantId, kind, key, JSON.stringify(doc), t],
      );
      return Number((r.rows[0] as { version: string | number }).version);
    } catch (error) {
      // 23505 = unique_violation：并发下两个请求都以为自己是第一个
      if ((error as { code?: string }).code === '23505') {
        throw new PgRepoError('RECORD_ALREADY_EXISTS', `${kind}/${key} already exists`, { kind, key });
      }
      throw error;
    }
  }

  async function list<T>(kind: string, options: { limit?: number } = {}): Promise<Array<StoredRecord<T>>> {
    const limit = options.limit ?? 1000;
    const r = await db.query(
      `select key, doc, version, created_at, updated_at
         from records_data
        where tenant_id = $1 and kind = $2
        order by created_at asc, key asc
        limit $3`,
      [tenantId, kind, limit],
    );
    return (r.rows as Row[]).map((row) => toRecord<T>(row));
  }

  return {
    get,
    put,
    insert,
    patch,
    list,
    async has(kind: string, key: string): Promise<boolean> {
      const r = await db.query(
        `select 1 from records_data where tenant_id = $1 and kind = $2 and key = $3`,
        [tenantId, kind, key],
      );
      return r.rows.length > 0;
    },
    async count(kind: string): Promise<number> {
      const r = await db.query(
        `select count(*)::int as n from records_data where tenant_id = $1 and kind = $2`,
        [tenantId, kind],
      );
      return Number((r.rows[0] as { n: number }).n);
    },
    async remove(kind: string, key: string): Promise<boolean> {
      const r = await db.query(
        `delete from records_data where tenant_id = $1 and kind = $2 and key = $3`,
        [tenantId, kind, key],
      );
      return (r.rowCount ?? 0) > 0;
    },
  };
}
