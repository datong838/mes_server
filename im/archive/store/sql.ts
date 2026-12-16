/**
 * archive/store/sql.ts —— 存档库的 PostgreSQL 实现（schema.sql 的代码侧落地）。
 *
 * 三件事：
 *  1. ensureArchiveSchema：建表 + 按租户建分区（幂等）
 *  2. PgArchiveStore：实现 pump 的 ArchiveWritePort（maxSeq / listSeqs / insertMany）
 *  3. createArchiveMessageSource：实现 filter/scan 的 MessageSource（只出文本，不出原始 payload）
 *
 * 不 import pg：只依赖 `{ query(text, params) }` 这个最小接口，便于测试与替换驱动。
 */

export interface SqlResult {
  rows: Array<Record<string, unknown>>;
  rowCount: number | null;
}

export interface SqlPool {
  query(text: string, params?: readonly unknown[]): Promise<SqlResult>;
}

const TENANT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** 分区名：只允许字母数字下划线，避免拼接注入。 */
export function partitionName(tenantId: string): string {
  if (!TENANT_ID_PATTERN.test(tenantId)) {
    throw new Error(`tenantId 含非法字符，拒绝建分区：${tenantId}`);
  }
  return `im_archive_message_t_${tenantId.toLowerCase().replace(/-/g, '_')}`;
}

const BASE_DDL = [
  `CREATE TABLE IF NOT EXISTS im_archive_message (
     tenant_id    TEXT   NOT NULL,
     sdk_app_id   TEXT   NOT NULL,
     group_id     TEXT   NOT NULL,
     seq          BIGINT NOT NULL,
     msg_id       TEXT   NOT NULL,
     sender_id    TEXT   NOT NULL,
     msg_type     TEXT   NOT NULL,
     payload      JSONB  NOT NULL,
     event_time   BIGINT NOT NULL,
     ingested_at  BIGINT NOT NULL,
     CONSTRAINT im_archive_message_pk PRIMARY KEY (tenant_id, group_id, seq)
   ) PARTITION BY LIST (tenant_id)`,
  `CREATE INDEX IF NOT EXISTS im_archive_message_group_seq_idx
     ON im_archive_message (tenant_id, group_id, seq)`,
  `CREATE INDEX IF NOT EXISTS im_archive_message_msg_id_idx
     ON im_archive_message (tenant_id, msg_id)`,
];

/** 建表 + 该租户分区（幂等；并发建同分区时吞掉 duplicate_table）。 */
export async function ensureArchiveSchema(pool: SqlPool, tenantId: string): Promise<void> {
  for (const stmt of BASE_DDL) {
    await pool.query(stmt);
  }
  const partition = partitionName(tenantId);
  try {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${partition} PARTITION OF im_archive_message FOR VALUES IN ('${tenantId}')`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // 42P07 duplicate_table：并发下另一个请求刚建好，视为成功
    if (!/already exists|duplicate table|42P07/i.test(message)) {
      throw error;
    }
  }
}

interface ArchiveMessageLike {
  groupId: string;
  seq: number;
  msgId: string;
  senderId: string;
  msgType: string;
  text: string;
  eventTime: number;
  raw: Record<string, unknown>;
}

/**
 * 写入端口 + 读取端口。
 * 写入按 (tenant, group, seq) 幂等：ON CONFLICT DO NOTHING，返回实际插入条数。
 */
export class PgArchiveStore {
  constructor(
    private readonly pool: SqlPool,
    private readonly sdkAppId: string,
  ) {}

  async maxSeq(tenantId: string, groupId: string): Promise<number> {
    const res = await this.pool.query(
      `SELECT COALESCE(MAX(seq), 0)::text AS max_seq
         FROM im_archive_message WHERE tenant_id = $1 AND group_id = $2`,
      [tenantId, groupId],
    );
    const raw = res.rows[0]?.['max_seq'];
    const value = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : 0;
    return Number.isFinite(value) ? value : 0;
  }

  async listSeqs(tenantId: string, groupId: string): Promise<number[]> {
    const res = await this.pool.query(
      `SELECT seq::text AS seq FROM im_archive_message
        WHERE tenant_id = $1 AND group_id = $2 ORDER BY seq ASC`,
      [tenantId, groupId],
    );
    return res.rows
      .map((row) => Number(row['seq']))
      .filter((n) => Number.isFinite(n));
  }

  async insertMany(
    tenantId: string,
    messages: readonly ArchiveMessageLike[],
  ): Promise<{ inserted: number; duplicates: number }> {
    if (messages.length === 0) return { inserted: 0, duplicates: 0 };

    const now = Date.now();
    const values: string[] = [];
    const params: unknown[] = [];
    let i = 1;
    for (const m of messages) {
      values.push(
        `($${i++}, $${i++}, $${i++}, $${i++}, $${i++}, $${i++}, $${i++}, $${i++}::jsonb, $${i++}, $${i++})`,
      );
      params.push(
        tenantId,
        this.sdkAppId,
        m.groupId,
        m.seq,
        m.msgId,
        m.senderId,
        m.msgType,
        // payload 里显式带上归一化文本：扫描按 payload->>'text' 取文，
        // 上游原文（可能没有 text 字段）一并保留在 raw 的其它键里。
        JSON.stringify({ ...(m.raw ?? {}), text: m.text ?? '' }),
        m.eventTime,
        now,
      );
    }

    const res = await this.pool.query(
      `INSERT INTO im_archive_message
         (tenant_id, sdk_app_id, group_id, seq, msg_id, sender_id, msg_type, payload, event_time, ingested_at)
       VALUES ${values.join(', ')}
       ON CONFLICT DO NOTHING
       RETURNING seq`,
      params,
    );
    const inserted = res.rows.length;
    return { inserted, duplicates: messages.length - inserted };
  }

  /** 按群取消息（供扫描/排障），按 seq 升序。 */
  async listByGroup(
    tenantId: string,
    groupId: string,
    limit: number,
    offset = 0,
  ): Promise<
    Array<{
      messageId: string;
      conversationId: string;
      senderId: string;
      text: string;
      createdAt: string;
      seq: number;
      msgType: string;
    }>
  > {
    const res = await this.pool.query(
      `SELECT msg_id, group_id, sender_id, msg_type, seq::text AS seq,
              payload->>'text' AS text, event_time::text AS event_time
         FROM im_archive_message
        WHERE tenant_id = $1 AND group_id = $2
        ORDER BY seq ASC
        LIMIT $3 OFFSET $4`,
      [tenantId, groupId, limit, offset],
    );
    return res.rows.map((row) => {
      const eventTime = Number(row['event_time']);
      return {
        messageId: String(row['msg_id'] ?? ''),
        conversationId: String(row['group_id'] ?? groupId),
        senderId: String(row['sender_id'] ?? ''),
        text: typeof row['text'] === 'string' ? row['text'] : '',
        createdAt: Number.isFinite(eventTime) ? new Date(eventTime).toISOString() : new Date(0).toISOString(),
        seq: Number(row['seq'] ?? 0),
        msgType: String(row['msg_type'] ?? 'unknown'),
      };
    });
  }

  /** 增量读取：seq > afterSeq 的消息（多端同步 resume 用，按 seq 升序）。 */
  async listAfterSeq(
    tenantId: string,
    groupId: string,
    afterSeq: number,
    limit: number,
  ): Promise<
    Array<{
      msgId: string;
      senderId: string;
      msgType: string;
      text: string;
      seq: number;
      eventTime: number;
    }>
  > {
    const res = await this.pool.query(
      `SELECT msg_id, seq::text AS seq, sender_id, msg_type,
              COALESCE(payload->>'text', '') AS text, event_time::text AS event_time
         FROM im_archive_message
        WHERE tenant_id = $1 AND group_id = $2 AND seq > $3
        ORDER BY seq ASC
        LIMIT $4`,
      [tenantId, groupId, afterSeq, limit],
    );
    return res.rows.map((row) => ({
      msgId: String(row['msg_id'] ?? ''),
      senderId: String(row['sender_id'] ?? ''),
      msgType: String(row['msg_type'] ?? 'unknown'),
      text: typeof row['text'] === 'string' ? row['text'] : '',
      seq: Number(row['seq'] ?? 0),
      eventTime: Number(row['event_time'] ?? 0),
    }));
  }

  /** 该群当前最小 seq；无数据返回 0（多端增量窗口过期判定用）。 */
  async minSeq(tenantId: string, groupId: string): Promise<number> {
    const res = await this.pool.query(
      `SELECT COALESCE(MIN(seq), 0)::text AS lo
         FROM im_archive_message WHERE tenant_id = $1 AND group_id = $2`,
      [tenantId, groupId],
    );
    const raw = res.rows[0]?.['lo'];
    const value = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : 0;
    return Number.isFinite(value) ? value : 0;
  }

  /** 统计：条数 + SEQ 区间（状态接口用）。 */
  async stats(
    tenantId: string,
    groupId?: string,
  ): Promise<{ rows: number; minSeq: number; maxSeq: number }> {
    const params: unknown[] = [tenantId];
    let where = 'tenant_id = $1';
    if (groupId !== undefined) {
      params.push(groupId);
      where += ' AND group_id = $2';
    }
    const res = await this.pool.query(
      `SELECT COUNT(*)::text AS n, COALESCE(MIN(seq),0)::text AS lo, COALESCE(MAX(seq),0)::text AS hi
         FROM im_archive_message WHERE ${where}`,
      params,
    );
    const row = res.rows[0] ?? {};
    return {
      rows: Number(row['n'] ?? 0),
      minSeq: Number(row['lo'] ?? 0),
      maxSeq: Number(row['hi'] ?? 0),
    };
  }

  /**
   * 适配 filter/scan 的 MessageSource。
   * 注意：只暴露文本与元数据，不暴露 payload 原文（§9.3 渲染层不可读）。
   */
  asMessageSource(tenantId: string): {
    listArchivedMessages(query: { conversationId?: string; limit: number; offset: number }): Promise<
      Array<{
        messageId: string;
        conversationId: string;
        senderId: string;
        text: string;
        createdAt: string;
      }>
    >;
  } {
    return {
      listArchivedMessages: async (query) => {
        const groups = query.conversationId !== undefined ? [query.conversationId] : await this.listGroups(tenantId);
        const out: Array<{
          messageId: string;
          conversationId: string;
          senderId: string;
          text: string;
          createdAt: string;
        }> = [];
        for (const groupId of groups) {
          const rows = await this.listByGroup(tenantId, groupId, query.limit, query.offset);
          for (const row of rows) {
            out.push({
              messageId: row.messageId,
              conversationId: row.conversationId,
              senderId: row.senderId,
              text: row.text,
              createdAt: row.createdAt,
            });
          }
          if (out.length >= query.limit) break;
        }
        return out.slice(0, query.limit);
      },
    };
  }

  /** 该租户已存档的群列表。 */
  async listGroups(tenantId: string): Promise<string[]> {
    const res = await this.pool.query(
      `SELECT DISTINCT group_id FROM im_archive_message WHERE tenant_id = $1 ORDER BY group_id`,
      [tenantId],
    );
    return res.rows.map((row) => String(row['group_id']));
  }
}
