import { randomUUID } from 'node:crypto';

export const ARCHIVE_ERROR_CODES = {
  INVALID_TENANT: 'INVALID_TENANT',
  INVALID_GROUP: 'INVALID_GROUP',
  INVALID_SEQ: 'INVALID_SEQ',
  INVALID_LIMIT: 'INVALID_LIMIT',
  INVALID_EVENT: 'INVALID_EVENT',
  TENANT_NOT_BOUND: 'TENANT_NOT_BOUND',
  DUPLICATE_MESSAGE: 'DUPLICATE_MESSAGE',
} as const;

export type ArchiveErrorCode =
  (typeof ARCHIVE_ERROR_CODES)[keyof typeof ARCHIVE_ERROR_CODES];

export class ArchiveError extends Error {
  readonly code: ArchiveErrorCode;

  constructor(code: ArchiveErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'ArchiveError';
    this.code = code;
  }
}

export interface NormalizedMessageEvent {
  readonly groupId: string;
  readonly seq: number;
  readonly msgId: string;
  readonly senderId: string;
  readonly msgType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly eventTime: number;
}

export interface TenantBinding {
  readonly tenantId: string;
  readonly sdkAppId: string;
}

export interface TenantRegistry {
  resolve(tenantId: string): TenantBinding | undefined;
}

export interface ArchiveRow {
  readonly tenantId: string;
  readonly sdkAppId: string;
  readonly groupId: string;
  readonly seq: number;
  readonly msgId: string;
  readonly senderId: string;
  readonly msgType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly eventTime: number;
  readonly ingestedAt: number;
}

export interface ArchiveMessageView {
  readonly tenantId: string;
  readonly groupId: string;
  readonly seq: number;
  readonly msgId: string;
  readonly senderId: string;
  readonly msgType: string;
  readonly eventTime: number;
}

export interface ArchiveQuery {
  readonly tenantId: string;
  readonly groupId: string;
  readonly fromSeq?: number;
  readonly toSeq?: number;
  readonly limit?: number;
}

export interface ArchiveIngestResult {
  readonly inserted: number;
  readonly duplicates: number;
  readonly stored: readonly ArchiveMessageView[];
}

export interface ArchiveRepo {
  insert(row: ArchiveRow): boolean;
  findByGroup(
    tenantId: string,
    groupId: string,
    fromSeq: number,
    toSeq: number,
    limit: number,
  ): readonly ArchiveRow[];
  countByTenant(tenantId: string): number;
}

function rowKey(tenantId: string, groupId: string, seq: number): string {
  return `${tenantId}\u0000${groupId}\u0000${seq}`;
}

export class InMemoryArchiveRepo implements ArchiveRepo {
  private readonly rows = new Map<string, ArchiveRow>();

  insert(row: ArchiveRow): boolean {
    const key = rowKey(row.tenantId, row.groupId, row.seq);
    if (this.rows.has(key)) {
      return false;
    }
    this.rows.set(key, row);
    return true;
  }

  findByGroup(
    tenantId: string,
    groupId: string,
    fromSeq: number,
    toSeq: number,
    limit: number,
  ): readonly ArchiveRow[] {
    const out: ArchiveRow[] = [];
    for (const row of this.rows.values()) {
      if (row.tenantId !== tenantId || row.groupId !== groupId) {
        continue;
      }
      if (row.seq < fromSeq || row.seq > toSeq) {
        continue;
      }
      out.push(row);
    }
    out.sort((a, b) => a.seq - b.seq);
    return out.slice(0, limit);
  }

  countByTenant(tenantId: string): number {
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.tenantId === tenantId) {
        count += 1;
      }
    }
    return count;
  }
}

export interface ArchiveStoreOptions {
  readonly repo?: ArchiveRepo;
  readonly now?: () => number;
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function toView(row: ArchiveRow): ArchiveMessageView {
  return {
    tenantId: row.tenantId,
    groupId: row.groupId,
    seq: row.seq,
    msgId: row.msgId,
    senderId: row.senderId,
    msgType: row.msgType,
    eventTime: row.eventTime,
  };
}

export class ArchiveStore {
  private readonly repo: ArchiveRepo;
  private readonly now: () => number;

  constructor(options: ArchiveStoreOptions = {}) {
    this.repo = options.repo ?? new InMemoryArchiveRepo();
    this.now = options.now ?? Date.now;
  }

  ingest(
    tenantId: string,
    events: readonly NormalizedMessageEvent[],
    registry: TenantRegistry,
  ): ArchiveIngestResult {
    if (!isNonEmptyString(tenantId)) {
      throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_TENANT, 'tenantId is required');
    }
    if (!Array.isArray(events)) {
      throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_EVENT, 'events must be an array');
    }
    const binding = registry.resolve(tenantId);
    if (binding === undefined) {
      throw new ArchiveError(
        ARCHIVE_ERROR_CODES.TENANT_NOT_BOUND,
        `tenant ${tenantId} is not bound`,
      );
    }
    const ingestedAt = this.now();
    let inserted = 0;
    let duplicates = 0;
    const stored: ArchiveMessageView[] = [];

    for (const event of events) {
      if (event == null || typeof event !== 'object') {
        throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_EVENT, 'event must be an object');
      }
      if (!isNonEmptyString(event.groupId)) {
        throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_GROUP, 'groupId is required');
      }
      if (!isFiniteNumber(event.seq) || event.seq < 0) {
        throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_SEQ, 'seq must be a non-negative number');
      }
      if (!isNonEmptyString(event.msgId)) {
        throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_EVENT, 'msgId is required');
      }
      if (!isNonEmptyString(event.senderId)) {
        throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_EVENT, 'senderId is required');
      }
      if (!isNonEmptyString(event.msgType)) {
        throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_EVENT, 'msgType is required');
      }
      if (!isFiniteNumber(event.eventTime)) {
        throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_EVENT, 'eventTime must be a number');
      }
      const payload: Readonly<Record<string, unknown>> =
        event.payload != null && typeof event.payload === 'object' ? event.payload : {};

      const row: ArchiveRow = {
        tenantId,
        sdkAppId: binding.sdkAppId,
        groupId: event.groupId,
        seq: event.seq,
        msgId: event.msgId,
        senderId: event.senderId,
        msgType: event.msgType,
        payload,
        eventTime: event.eventTime,
        ingestedAt,
      };

      const ok = this.repo.insert(row);
      if (ok) {
        inserted += 1;
        stored.push(toView(row));
      } else {
        duplicates += 1;
      }
    }

    return { inserted, duplicates, stored };
  }

  query(query: ArchiveQuery): readonly ArchiveMessageView[] {
    if (query == null || typeof query !== 'object') {
      throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_TENANT, 'query is required');
    }
    if (!isNonEmptyString(query.tenantId)) {
      throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_TENANT, 'tenantId is required');
    }
    if (!isNonEmptyString(query.groupId)) {
      throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_GROUP, 'groupId is required');
    }
    const fromSeq = query.fromSeq ?? 0;
    if (!isFiniteNumber(fromSeq) || fromSeq < 0) {
      throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_SEQ, 'fromSeq must be a non-negative number');
    }
    const toSeq = query.toSeq ?? Number.MAX_SAFE_INTEGER;
    if (!isFiniteNumber(toSeq) || toSeq < fromSeq) {
      throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_SEQ, 'toSeq must be >= fromSeq');
    }
    const limit = query.limit ?? DEFAULT_LIMIT;
    if (!isFiniteNumber(limit) || limit <= 0 || limit > MAX_LIMIT) {
      throw new ArchiveError(
        ARCHIVE_ERROR_CODES.INVALID_LIMIT,
        `limit must be between 1 and ${MAX_LIMIT}`,
      );
    }

    const rows = this.repo.findByGroup(query.tenantId, query.groupId, fromSeq, toSeq, limit);
    return rows.map(toView);
  }

  count(tenantId: string): number {
    if (!isNonEmptyString(tenantId)) {
      throw new ArchiveError(ARCHIVE_ERROR_CODES.INVALID_TENANT, 'tenantId is required');
    }
    return this.repo.countByTenant(tenantId);
  }
}

export function eventDigest(event: NormalizedMessageEvent): string {
  const canonical = JSON.stringify({
    groupId: event.groupId,
    seq: event.seq,
    msgId: event.msgId,
    senderId: event.senderId,
    msgType: event.msgType,
    eventTime: event.eventTime,
  });
  return `${event.groupId}:${event.seq}:${event.msgId}:${canonical.length}`;
}

export function newArchiveId(): string {
  return randomUUID();
}
