/**
 * idempotency-pg.ts —— `IdempotencyStore` 的 PG 实现（core-01）。
 *
 * 表 `idempotency_data` 主键 `(tenant_id, key)`：并发下同一个幂等键只可能有一行，
 * 靠主键而不是「先查再插」——后者在并发时两边都查不到、都插，变成双执行。
 *
 * `set` 用 upsert：状态机推进（in_progress → completed/failed）走同一条记录，
 * `created_at` 只在首次写入时固定，`updated_at` 每次推进都更新。
 */
import type { IdempotencyRecord, IdempotencyStatus, IdempotencyStore } from '../core/idempotency.js';
import type { JsonValue } from '../core/validate.js';
import type { PgRepoDeps } from './pg-repo.contract.js';

interface Row {
  key: string;
  api_id: string;
  request_hash: string;
  status: string;
  result: unknown;
  error: unknown;
  receipt_id: string | null;
  created_at: Date;
  updated_at: Date;
  expires_at: Date;
}

function toRecord<T>(row: Row): IdempotencyRecord<T> {
  return {
    key: row.key,
    apiId: row.api_id,
    requestHash: row.request_hash,
    status: row.status as IdempotencyStatus,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    ...(row.result === null ? {} : { result: row.result as T }),
    ...(row.error === null ? {} : { error: row.error as IdempotencyRecord<T>['error'] }),
    ...(row.receipt_id === null ? {} : { receiptId: row.receipt_id }),
  };
}

export function createPgIdempotencyStore<TResult extends JsonValue = JsonValue>(
  deps: PgRepoDeps,
): IdempotencyStore<TResult> {
  const { pool, tenantId } = deps;

  return {
    async get(key: string): Promise<IdempotencyRecord<TResult> | undefined> {
      const r = await pool.query(
        `select key, api_id, request_hash, status, result, error, receipt_id,
                created_at, updated_at, expires_at
           from idempotency_data where tenant_id = $1 and key = $2`,
        [tenantId, key],
      );
      const row = r.rows[0] as Row | undefined;
      return row === undefined ? undefined : toRecord<TResult>(row);
    },

    async set(record: IdempotencyRecord<TResult>): Promise<void> {
      await pool.query(
        `insert into idempotency_data
           (tenant_id, key, api_id, request_hash, status, result, error, receipt_id,
            created_at, updated_at, expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         on conflict (tenant_id, key) do update
            set api_id = excluded.api_id,
                request_hash = excluded.request_hash,
                status = excluded.status,
                result = excluded.result,
                error = excluded.error,
                receipt_id = excluded.receipt_id,
                updated_at = excluded.updated_at,
                expires_at = excluded.expires_at`,
        [tenantId, record.key, record.apiId, record.requestHash, record.status,
          record.result === undefined ? null : JSON.stringify(record.result),
          record.error === undefined ? null : JSON.stringify(record.error),
          record.receiptId ?? null, record.createdAt, record.updatedAt, record.expiresAt],
      );
    },

    async delete(key: string): Promise<void> {
      await pool.query(`delete from idempotency_data where tenant_id = $1 and key = $2`, [tenantId, key]);
    },
  };
}
