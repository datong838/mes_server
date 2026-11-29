/**
 * receipt-pg.ts —— 回执的 PG 存取（core-01）。
 *
 * `core/receipt.ts` 里回执是一个**值**（create/complete/fail 都是纯函数），
 * 没有 Store 接口；落库的职责在各 api 的 repo（`findReceipt/saveReceipt`）。
 * 这里提供注册表级/跨 api 用得到的读写，避免每处手拼 SQL。
 *
 * 表的限制（见 `0002_business.sql`）：
 *   · 主键 `(tenant_id, created_at, id)`，没有 updated_at 列
 *   → `updatedAt` 存在 `body` 里；读取时还原
 *   · 状态推进用 upsert（同 createdAt 同 id），不新建一行——否则回执会被"分裂"成多条
 */
import type { Receipt, ReceiptStatus } from '../core/receipt.js';
import type { JsonValue } from '../core/validate.js';
import type { PgRepoDeps } from './pg-repo.contract.js';

interface Row {
  id: string;
  api_id: string;
  idem_key: string;
  request_hash: string;
  status: string;
  body: { result?: JsonValue; error?: JsonValue; updatedAt?: string } | null;
  created_at: Date;
}

function toReceipt(row: Row): Receipt {
  const body = row.body ?? {};
  return {
    receiptId: row.id,
    apiId: row.api_id,
    idempotencyKey: row.idem_key,
    requestHash: row.request_hash,
    status: row.status as ReceiptStatus,
    createdAt: row.created_at.toISOString(),
    updatedAt: body.updatedAt ?? row.created_at.toISOString(),
    ...(body.result === undefined ? {} : { result: body.result }),
    ...(body.error === undefined ? {} : { error: body.error as unknown as Receipt['error'] }),
  };
}

export interface PgReceiptStore {
  /** 写入/推进回执（同 receiptId + createdAt 视为同一条）。 */
  save(receipt: Receipt): Promise<void>;
  findByIdempotencyKey(apiId: string, idempotencyKey: string): Promise<Receipt | undefined>;
  findById(receiptId: string): Promise<Receipt | undefined>;
  listByApi(apiId: string, limit?: number): Promise<Receipt[]>;
}

export function createPgReceiptStore(deps: PgRepoDeps): PgReceiptStore {
  const { pool, tenantId } = deps;

  return {
    async save(receipt: Receipt): Promise<void> {
      const body = {
        ...(receipt.result === undefined ? {} : { result: receipt.result }),
        ...(receipt.error === undefined ? {} : { error: receipt.error }),
        updatedAt: receipt.updatedAt,
      };
      await pool.query(
        `insert into receipts_data (tenant_id, created_at, id, api_id, idem_key, request_hash, status, body)
         values ($1,$2,$3,$4,$5,$6,$7,$8)
         on conflict (tenant_id, created_at, id) do update
            set api_id = excluded.api_id,
                idem_key = excluded.idem_key,
                request_hash = excluded.request_hash,
                status = excluded.status,
                body = excluded.body`,
        [tenantId, receipt.createdAt, receipt.receiptId, receipt.apiId,
          receipt.idempotencyKey, receipt.requestHash, receipt.status, JSON.stringify(body)],
      );
    },

    async findByIdempotencyKey(apiId: string, idempotencyKey: string): Promise<Receipt | undefined> {
      const r = await pool.query(
        `select id, api_id, idem_key, request_hash, status, body, created_at
           from receipts_data
          where tenant_id = $1 and api_id = $2 and idem_key = $3
          order by created_at desc limit 1`,
        [tenantId, apiId, idempotencyKey],
      );
      const row = r.rows[0] as Row | undefined;
      return row === undefined ? undefined : toReceipt(row);
    },

    async findById(receiptId: string): Promise<Receipt | undefined> {
      const r = await pool.query(
        `select id, api_id, idem_key, request_hash, status, body, created_at
           from receipts_data
          where tenant_id = $1 and id = $2
          order by created_at desc limit 1`,
        [tenantId, receiptId],
      );
      const row = r.rows[0] as Row | undefined;
      return row === undefined ? undefined : toReceipt(row);
    },

    async listByApi(apiId: string, limit = 100): Promise<Receipt[]> {
      const r = await pool.query(
        `select id, api_id, idem_key, request_hash, status, body, created_at
           from receipts_data
          where tenant_id = $1 and api_id = $2
          order by created_at desc limit $3`,
        [tenantId, apiId, limit],
      );
      return (r.rows as Row[]).map(toReceipt);
    },
  };
}
