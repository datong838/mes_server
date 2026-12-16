/**
 * multidevice/store.ts —— 多端同步的状态存储端口 + 内存实现（测试/无池降级用）。
 *
 * PG 实现见 pg-store.ts；二者实现同一接口，service 不感知存储细节。
 */
import type { RegisteredDevice, SyncGroupEvent } from './types.js';

export interface MultiDeviceStore {
  /** 查 deviceId 归属账号；未登记返回 null（跨账号冲突判定用） */
  findDeviceOwner(deviceId: string): Promise<string | null>;
  getDevice(accountId: string, deviceId: string): Promise<RegisteredDevice | null>;
  listDevices(accountId: string): Promise<RegisteredDevice[]>;
  putDevice(device: RegisteredDevice): Promise<void>;

  /** 已读位点；未设置返回 0 */
  getReadCursor(accountId: string, conversationId: string): Promise<number>;
  setReadCursor(accountId: string, conversationId: string, readSeq: number, updatedAt: number): Promise<void>;

  /** 群成员事件；按 eventId 幂等，返回 true=新插入 / false=已存在 */
  insertGroupEvent(event: SyncGroupEvent): Promise<boolean>;
  /** 取某群 seq > afterSeq 的事件，按 seq 升序，最多 limit 条 */
  listGroupEvents(groupId: string, afterSeq: number, limit: number): Promise<SyncGroupEvent[]>;
}

export class InMemoryMultiDeviceStore implements MultiDeviceStore {
  private readonly devices = new Map<string, Map<string, RegisteredDevice>>();
  /** conversationId -> accountId -> readSeq */
  private readonly readCursors = new Map<string, Map<string, number>>();
  /** groupId -> eventId -> event */
  private readonly events = new Map<string, Map<string, SyncGroupEvent>>();

  async findDeviceOwner(deviceId: string): Promise<string | null> {
    for (const [accountId, bucket] of this.devices) {
      if (bucket.has(deviceId)) return accountId;
      void accountId;
    }
    return null;
  }

  async getDevice(accountId: string, deviceId: string): Promise<RegisteredDevice | null> {
    return this.devices.get(accountId)?.get(deviceId) ?? null;
  }

  async listDevices(accountId: string): Promise<RegisteredDevice[]> {
    return Array.from(this.devices.get(accountId)?.values() ?? []);
  }

  async putDevice(device: RegisteredDevice): Promise<void> {
    let bucket = this.devices.get(device.accountId);
    if (bucket === undefined) {
      bucket = new Map();
      this.devices.set(device.accountId, bucket);
    }
    bucket.set(device.deviceId, { ...device });
  }

  async getReadCursor(accountId: string, conversationId: string): Promise<number> {
    return this.readCursors.get(conversationId)?.get(accountId) ?? 0;
  }

  async setReadCursor(
    accountId: string,
    conversationId: string,
    readSeq: number,
    _updatedAt: number,
  ): Promise<void> {
    let bucket = this.readCursors.get(conversationId);
    if (bucket === undefined) {
      bucket = new Map();
      this.readCursors.set(conversationId, bucket);
    }
    bucket.set(accountId, readSeq);
  }

  async insertGroupEvent(event: SyncGroupEvent): Promise<boolean> {
    let bucket = this.events.get(event.groupId);
    if (bucket === undefined) {
      bucket = new Map();
      this.events.set(event.groupId, bucket);
    }
    if (bucket.has(event.eventId)) return false;
    bucket.set(event.eventId, { ...event });
    return true;
  }

  async listGroupEvents(groupId: string, afterSeq: number, limit: number): Promise<SyncGroupEvent[]> {
    const bucket = this.events.get(groupId);
    if (bucket === undefined) return [];
    return Array.from(bucket.values())
      .filter((e) => e.seq > afterSeq)
      .sort((a, b) => a.seq - b.seq || a.eventId.localeCompare(b.eventId))
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }
}
