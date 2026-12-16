/**
 * multidevice/service.ts —— 多端信息读同步服务（Q2-multi-device 协议实现）。
 *
 * 覆盖 multidevice.md / config.json 的全部语义：
 *   - 设备登记：每账号最多 8 台；同一 deviceId 被不同账号占用 → IM_DEVICE_CONFLICT
 *   - 增量同步 resume：按 since 拉消息（≤500 条/批，hasMore 指示继续）+ 群成员事件（eventId 去重）
 *   - 已读位点：(conversationId, accountId) -> readSeq，多端共享、单调 max 合并、重复上报无副作用
 *   - 增量窗口过期：since + 1 < 最早可回放 seq → resyncRequired=true（客户端清缓存全量重拉）
 */
import type { MultiDeviceStore } from './store.js';
import {
  MAX_DEVICES_PER_ACCOUNT,
  MAX_RESUME_BATCH,
  MULTIDEVICE_ERROR_CODES,
  MultiDeviceError,
  type IngestGroupEventResult,
  type MarkReadResult,
  type RegisterDeviceResult,
  type ResumeResult,
  type SyncGroupEvent,
  type SyncGroupEventType,
  type SyncMessage,
} from './types.js';

/** 会话消息增量读取端口（生产由归档库适配，测试可注入内存实现）。 */
export interface SyncMessageSource {
  listAfter(
    conversationId: string,
    afterSeq: number,
    limit: number,
  ): Promise<{ messages: SyncMessage[]; hasMore: boolean; earliestSeq: number | null }>;
}

export interface MultiDeviceSyncServiceDeps {
  store: MultiDeviceStore;
  /** 不注入时 resume 返回空消息列表（仅同步已读位点与事件） */
  source?: SyncMessageSource;
  now?: () => number;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MultiDeviceError(MULTIDEVICE_ERROR_CODES.INVALID_PARAM, `${field} must be a non-empty string`);
  }
  return value.trim();
}

function requireNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new MultiDeviceError(MULTIDEVICE_ERROR_CODES.INVALID_PARAM, `${field} must be a non-negative integer`);
  }
  return value;
}

function optionalNonNegativeInt(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  return requireNonNegativeInt(value, field);
}

const EVENT_TYPES: readonly SyncGroupEventType[] = ['group.member.added', 'group.member.removed'];

export class MultiDeviceSyncService {
  private readonly store: MultiDeviceStore;
  private readonly source: SyncMessageSource | undefined;
  private readonly now: () => number;

  constructor(deps: MultiDeviceSyncServiceDeps) {
    this.store = deps.store;
    this.source = deps.source;
    this.now = deps.now ?? Date.now;
  }

  /** 设备登记（幂等：同账号同设备重复登记只刷新 lastSeenAt）。 */
  async registerDevice(input: { accountId: unknown; deviceId: unknown }): Promise<RegisterDeviceResult> {
    const accountId = requireNonEmpty(input.accountId, 'accountId');
    const deviceId = requireNonEmpty(input.deviceId, 'deviceId');

    const owner = await this.store.findDeviceOwner(deviceId);
    if (owner !== null && owner !== accountId) {
      throw new MultiDeviceError(
        MULTIDEVICE_ERROR_CODES.DEVICE_CONFLICT,
        `deviceId ${deviceId} 已被其他账号占用`,
      );
    }

    const nowMs = this.now();
    const existing = await this.store.getDevice(accountId, deviceId);
    if (existing !== null) {
      await this.store.putDevice({ ...existing, lastSeenAt: nowMs });
      const devices = await this.store.listDevices(accountId);
      return {
        accountId,
        deviceId,
        registeredAt: existing.registeredAt,
        deviceCount: devices.length,
      };
    }

    const devices = await this.store.listDevices(accountId);
    if (devices.length >= MAX_DEVICES_PER_ACCOUNT) {
      throw new MultiDeviceError(
        MULTIDEVICE_ERROR_CODES.DEVICE_LIMIT_EXCEEDED,
        `账号设备数已达上限 ${MAX_DEVICES_PER_ACCOUNT}`,
      );
    }

    await this.store.putDevice({
      accountId,
      deviceId,
      registeredAt: nowMs,
      lastSeenAt: nowMs,
    });
    return { accountId, deviceId, registeredAt: nowMs, deviceCount: devices.length + 1 };
  }

  /** 增量同步/重连回放：sync:resume { since: lastSeq }。 */
  async resume(input: {
    accountId: unknown;
    deviceId: unknown;
    conversationId: unknown;
    since?: unknown;
  }): Promise<ResumeResult> {
    const accountId = requireNonEmpty(input.accountId, 'accountId');
    const deviceId = requireNonEmpty(input.deviceId, 'deviceId');
    const conversationId = requireNonEmpty(input.conversationId, 'conversationId');
    const since = optionalNonNegativeInt(input.since, 'since', 0);

    const device = await this.store.getDevice(accountId, deviceId);
    if (device === null) {
      throw new MultiDeviceError(
        MULTIDEVICE_ERROR_CODES.UNAUTHORIZED,
        `设备未登记或不属于该账号: ${deviceId}`,
      );
    }
    await this.store.putDevice({ ...device, lastSeenAt: this.now() });

    let messages: SyncMessage[] = [];
    let hasMore = false;
    let resyncRequired = false;

    if (this.source !== undefined) {
      const page = await this.source.listAfter(conversationId, since, MAX_RESUME_BATCH);
      if (page.earliestSeq !== null && since + 1 < page.earliestSeq) {
        resyncRequired = true;
        messages = [];
        hasMore = false;
      } else {
        messages = page.messages;
        hasMore = page.hasMore;
      }
    }

    const events = await this.store.listGroupEvents(conversationId, since, MAX_RESUME_BATCH);
    const readSeq = await this.store.getReadCursor(accountId, conversationId);

    const maxMessageSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : since;
    const maxEventSeq = events.length > 0 ? events[events.length - 1]!.seq : since;
    const lastSeq = Math.max(since, maxMessageSeq, maxEventSeq);

    return {
      conversationId,
      since,
      messages,
      events,
      readSeq,
      lastSeq,
      hasMore,
      resyncRequired,
    };
  }

  /** 上报已读位点（单调 max 合并，多端共享，重复上报无副作用）。 */
  async markRead(input: {
    accountId: unknown;
    conversationId: unknown;
    readSeq: unknown;
  }): Promise<MarkReadResult> {
    const accountId = requireNonEmpty(input.accountId, 'accountId');
    const conversationId = requireNonEmpty(input.conversationId, 'conversationId');
    const readSeq = requireNonNegativeInt(input.readSeq, 'readSeq');

    const previousReadSeq = await this.store.getReadCursor(accountId, conversationId);
    const merged = Math.max(previousReadSeq, readSeq);
    const advanced = merged > previousReadSeq;
    if (advanced) {
      await this.store.setReadCursor(accountId, conversationId, merged, this.now());
    }
    return { conversationId, accountId, readSeq: merged, previousReadSeq, advanced };
  }

  /** 写入群成员变更事件（group.member.added / group.member.removed），eventId 幂等去重。 */
  async ingestGroupEvent(input: {
    groupId: unknown;
    type: unknown;
    seq: unknown;
    memberAccount: unknown;
    eventId?: unknown;
    timestamp?: unknown;
  }): Promise<IngestGroupEventResult> {
    const groupId = requireNonEmpty(input.groupId, 'groupId');
    const memberAccount = requireNonEmpty(input.memberAccount, 'memberAccount');
    const seq = requireNonNegativeInt(input.seq, 'seq');
    if (typeof input.type !== 'string' || !(EVENT_TYPES as readonly string[]).includes(input.type)) {
      throw new MultiDeviceError(
        MULTIDEVICE_ERROR_CODES.INVALID_PARAM,
        `type must be one of ${EVENT_TYPES.join('|')}`,
      );
    }
    const type = input.type as SyncGroupEventType;

    const eventId =
      input.eventId === undefined
        ? `${groupId}:${seq}:${type}:${memberAccount}`
        : requireNonEmpty(input.eventId, 'eventId');
    const timestamp =
      input.timestamp === undefined
        ? this.now()
        : typeof input.timestamp === 'number' && Number.isFinite(input.timestamp)
          ? input.timestamp
          : (() => {
              throw new MultiDeviceError(MULTIDEVICE_ERROR_CODES.INVALID_PARAM, 'timestamp must be a finite number');
            })();

    const event: SyncGroupEvent = { eventId, type, groupId, seq, memberAccount, timestamp };
    const inserted = await this.store.insertGroupEvent(event);
    return { event, deduped: !inserted };
  }

  /** 查询当前已读位点（按账号/会话）。 */
  async getReadSeq(accountId: string, conversationId: string): Promise<number> {
    return this.store.getReadCursor(accountId, conversationId);
  }
}

export function isMultiDeviceError(error: unknown): error is MultiDeviceError {
  return error instanceof MultiDeviceError;
}
