/**
 * outbox-pg.ts —— `OutboxStore` 的 PG 实现（core-01）。
 *
 * 表 `outbox_data` 的主键是 `(tenant_id, created_at, id)`——这是分区就绪设计
 * （追加型表按 created_at 做路由键）。带来的两个后果：
 *   ① `get(id)` / `update(event)` 不能只按 id 走主键，必须带 tenant 并取最新一条；
 *      M3 数据量小可接受，M4 加 `(tenant_id, id)` 索引再优化
 *   ② 更新用 `where tenant_id and id`（不加 created_at 等值比较：JS 的 ISO 是毫秒，
 *      PG 是微秒，等值比较会因精度差异匹配不到）
 *
 * `listReady(nowIso, limit)` 走 `(status, available_at)` 索引，只取 pending 且到期的。
 */
import type { OutboxEvent, OutboxStatus, OutboxStore } from '../core/outbox.js';
import type { JsonValue } from '../core/validate.js';
import { PgRepoError, type PgRepoDeps } from './pg-repo.contract.js';

interface Row {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: unknown;
  status: string;
  idempotency_key: string;
  attempts: number;
  available_at: Date;
  created_at: Date;
  updated_at: Date;
  published_at: Date | null;
  last_error: string | null;
}

function toEvent<T>(row: Row): OutboxEvent<T> {
  return {
    id: row.id,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    payload: row.payload as T,
    status: row.status as OutboxStatus,
    idempotencyKey: row.idempotency_key,
    attempts: Number(row.attempts),
    availableAt: row.available_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    ...(row.published_at === null ? {} : { publishedAt: row.published_at.toISOString() }),
    ...(row.last_error === null ? {} : { lastError: row.last_error }),
  };
}

const COLS = `id, aggregate_type, aggregate_id, event_type, payload, status,
              idempotency_key, attempts, available_at, created_at, updated_at,
              published_at, last_error`;

export function createPgOutboxStore<TPayload extends JsonValue = JsonValue>(
  deps: PgRepoDeps,
): OutboxStore<TPayload> {
  const { pool, tenantId, now } = deps;

  return {
    async insert(event: OutboxEvent<TPayload>): Promise<void> {
      try {
        await pool.query(
          `insert into outbox_data
             (tenant_id, created_at, id, aggregate_type, aggregate_id, event_type,
              payload, status, idempotency_key, attempts, available_at, updated_at,
              published_at, last_error)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [tenantId, event.createdAt, event.id, event.aggregateType, event.aggregateId,
            event.eventType, JSON.stringify(event.payload), event.status, event.idempotencyKey,
            event.attempts, event.availableAt, event.updatedAt,
            event.publishedAt ?? null, event.lastError ?? null],
        );
      } catch (error) {
        // 23505：同 (tenant_id, idempotency_key) 已存在 —— 入队必须幂等，不能重复发事件
        if ((error as { code?: string }).code === '23505') {
          throw new PgRepoError('OUTBOX_DUPLICATE', `outbox event for key ${event.idempotencyKey} already exists`, {
            idempotencyKey: event.idempotencyKey,
          });
        }
        throw error;
      }
    },

    async get(id: string): Promise<OutboxEvent<TPayload> | undefined> {
      const r = await pool.query(
        `select ${COLS} from outbox_data
          where tenant_id = $1 and id = $2
          order by created_at desc limit 1`,
        [tenantId, id],
      );
      const row = r.rows[0] as Row | undefined;
      return row === undefined ? undefined : toEvent<TPayload>(row);
    },

    async update(event: OutboxEvent<TPayload>): Promise<void> {
      await pool.query(
        `update outbox_data
            set payload = $3, status = $4, attempts = $5, available_at = $6,
                updated_at = $7, published_at = $8, last_error = $9
          where tenant_id = $1 and id = $2`,
        [tenantId, event.id, JSON.stringify(event.payload), event.status, event.attempts,
          event.availableAt, event.updatedAt, event.publishedAt ?? null, event.lastError ?? null],
      );
    },

    async findByIdempotencyKey(key: string): Promise<OutboxEvent<TPayload> | undefined> {
      const r = await pool.query(
        `select ${COLS} from outbox_data
          where tenant_id = $1 and idempotency_key = $2 limit 1`,
        [tenantId, key],
      );
      const row = r.rows[0] as Row | undefined;
      return row === undefined ? undefined : toEvent<TPayload>(row);
    },

    async listReady(nowIso: string, limit: number): Promise<OutboxEvent<TPayload>[]> {
      const r = await pool.query(
        `select ${COLS} from outbox_data
          where tenant_id = $1 and status = 'pending' and available_at <= $2
          order by available_at asc, created_at asc
          limit $3`,
        [tenantId, nowIso, limit],
      );
      return (r.rows as Row[]).map((row) => toEvent<TPayload>(row));
    },

    async findByAggregate(aggregateType: string, aggregateId: string): Promise<OutboxEvent<TPayload>[]> {
      const r = await pool.query(
        `select ${COLS} from outbox_data
          where tenant_id = $1 and aggregate_type = $2 and aggregate_id = $3
          order by created_at asc`,
        [tenantId, aggregateType, aggregateId],
      );
      return (r.rows as Row[]).map((row) => toEvent<TPayload>(row));
    },

    async all(): Promise<OutboxEvent<TPayload>[]> {
      const r = await pool.query(
        `select ${COLS} from outbox_data where tenant_id = $1 order by created_at asc`,
        [tenantId],
      );
      return (r.rows as Row[]).map((row) => toEvent<TPayload>(row));
    },
  };
}

/** 供服务层构造新事件时用的默认值（纯函数，不碰库）。 */
export function newOutboxTimestamps(now: () => Date): { createdAt: string; updatedAt: string } {
  const t = now().toISOString();
  return { createdAt: t, updatedAt: t };
}
