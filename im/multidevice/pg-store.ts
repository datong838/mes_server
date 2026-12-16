/**
 * multidevice/pg-store.ts —— 多端同步状态的 PostgreSQL 实现（不 import pg，只依赖 SqlPool）。
 *
 * 表（tenant 隔离，均带 tenant_id 且进主键）：
 *   im_sync_device        账号下已登记设备（最多 8 台由 service 控制）
 *   im_sync_device_owner  deviceId 全局归属（跨账号冲突判定）
 *   im_sync_read_cursor   (conversation, account) -> readSeq，单调 max 合并
 *   im_sync_group_event   群成员变更事件（eventId 幂等）
 */
import type { SqlPool } from '../archive/store/sql.js';
import type { MultiDeviceStore } from './store.js';
import type { RegisteredDevice, SyncGroupEvent, SyncGroupEventType } from './types.js';

const MULTIDEVICE_DDL = [
  `CREATE TABLE IF NOT EXISTS im_sync_device (
     tenant_id     TEXT   NOT NULL,
     account_id    TEXT   NOT NULL,
     device_id     TEXT   NOT NULL,
     registered_at BIGINT NOT NULL,
     last_seen_at  BIGINT NOT NULL,
     PRIMARY KEY (tenant_id, account_id, device_id)
   )`,
  `CREATE TABLE IF NOT EXISTS im_sync_device_owner (
     tenant_id  TEXT NOT NULL,
     device_id  TEXT NOT NULL,
     account_id TEXT NOT NULL,
     PRIMARY KEY (tenant_id, device_id)
   )`,
  `CREATE TABLE IF NOT EXISTS im_sync_read_cursor (
     tenant_id       TEXT   NOT NULL,
     conversation_id TEXT   NOT NULL,
     account_id      TEXT   NOT NULL,
     read_seq        BIGINT NOT NULL,
     updated_at      BIGINT NOT NULL,
     PRIMARY KEY (tenant_id, conversation_id, account_id)
   )`,
  `CREATE TABLE IF NOT EXISTS im_sync_group_event (
     tenant_id      TEXT   NOT NULL,
     group_id       TEXT   NOT NULL,
     event_id       TEXT   NOT NULL,
     seq            BIGINT NOT NULL,
     type           TEXT   NOT NULL,
     member_account TEXT   NOT NULL,
     occurred_at    BIGINT NOT NULL,
     PRIMARY KEY (tenant_id, group_id, event_id)
   )`,
  `CREATE INDEX IF NOT EXISTS im_sync_group_event_seq_idx
     ON im_sync_group_event (tenant_id, group_id, seq)`,
];

export async function ensureMultiDeviceSchema(pool: SqlPool): Promise<void> {
  for (const stmt of MULTIDEVICE_DDL) {
    await pool.query(stmt);
  }
}

function toNum(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

export class PgMultiDeviceStore implements MultiDeviceStore {
  constructor(
    private readonly pool: SqlPool,
    private readonly tenantId: string,
  ) {}

  async findDeviceOwner(deviceId: string): Promise<string | null> {
    const res = await this.pool.query(
      `SELECT account_id FROM im_sync_device_owner WHERE tenant_id = $1 AND device_id = $2`,
      [this.tenantId, deviceId],
    );
    const row = res.rows[0];
    return row === undefined ? null : String(row['account_id']);
  }

  async getDevice(accountId: string, deviceId: string): Promise<RegisteredDevice | null> {
    const res = await this.pool.query(
      `SELECT account_id, device_id, registered_at, last_seen_at
         FROM im_sync_device WHERE tenant_id = $1 AND account_id = $2 AND device_id = $3`,
      [this.tenantId, accountId, deviceId],
    );
    const row = res.rows[0];
    if (row === undefined) return null;
    return {
      accountId: String(row['account_id']),
      deviceId: String(row['device_id']),
      registeredAt: toNum(row['registered_at']),
      lastSeenAt: toNum(row['last_seen_at']),
    };
  }

  async listDevices(accountId: string): Promise<RegisteredDevice[]> {
    const res = await this.pool.query(
      `SELECT account_id, device_id, registered_at, last_seen_at
         FROM im_sync_device WHERE tenant_id = $1 AND account_id = $2
        ORDER BY registered_at ASC, device_id ASC`,
      [this.tenantId, accountId],
    );
    return res.rows.map((row) => ({
      accountId: String(row['account_id']),
      deviceId: String(row['device_id']),
      registeredAt: toNum(row['registered_at']),
      lastSeenAt: toNum(row['last_seen_at']),
    }));
  }

  async putDevice(device: RegisteredDevice): Promise<void> {
    await this.pool.query(
      `INSERT INTO im_sync_device (tenant_id, account_id, device_id, registered_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, account_id, device_id)
       DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
      [this.tenantId, device.accountId, device.deviceId, device.registeredAt, device.lastSeenAt],
    );
    await this.pool.query(
      `INSERT INTO im_sync_device_owner (tenant_id, device_id, account_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, device_id) DO NOTHING`,
      [this.tenantId, device.deviceId, device.accountId],
    );
  }

  async getReadCursor(accountId: string, conversationId: string): Promise<number> {
    const res = await this.pool.query(
      `SELECT read_seq::text AS read_seq FROM im_sync_read_cursor
        WHERE tenant_id = $1 AND conversation_id = $2 AND account_id = $3`,
      [this.tenantId, conversationId, accountId],
    );
    const row = res.rows[0];
    return row === undefined ? 0 : toNum(row['read_seq']);
  }

  async setReadCursor(
    accountId: string,
    conversationId: string,
    readSeq: number,
    updatedAt: number,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO im_sync_read_cursor (tenant_id, conversation_id, account_id, read_seq, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, conversation_id, account_id)
       DO UPDATE SET read_seq = EXCLUDED.read_seq, updated_at = EXCLUDED.updated_at
       WHERE im_sync_read_cursor.read_seq < EXCLUDED.read_seq`,
      [this.tenantId, conversationId, accountId, readSeq, updatedAt],
    );
  }

  async insertGroupEvent(event: SyncGroupEvent): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO im_sync_group_event
         (tenant_id, group_id, event_id, seq, type, member_account, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id, group_id, event_id) DO NOTHING
       RETURNING event_id`,
      [
        this.tenantId,
        event.groupId,
        event.eventId,
        event.seq,
        event.type,
        event.memberAccount,
        event.timestamp,
      ],
    );
    return res.rows.length > 0;
  }

  async listGroupEvents(groupId: string, afterSeq: number, limit: number): Promise<SyncGroupEvent[]> {
    const res = await this.pool.query(
      `SELECT event_id, group_id, seq::text AS seq, type, member_account, occurred_at::text AS occurred_at
         FROM im_sync_group_event
        WHERE tenant_id = $1 AND group_id = $2 AND seq > $3
        ORDER BY seq ASC, event_id ASC
        LIMIT $4`,
      [this.tenantId, groupId, afterSeq, limit],
    );
    return res.rows.map((row) => ({
      eventId: String(row['event_id']),
      type: String(row['type']) as SyncGroupEventType,
      groupId: String(row['group_id']),
      seq: toNum(row['seq']),
      memberAccount: String(row['member_account']),
      timestamp: toNum(row['occurred_at']),
    }));
  }
}
