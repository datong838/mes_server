/**
 * multidevice/types.ts —— 多端同步（Q2-multi-device / I-ELEC）的领域类型与错误码。
 *
 * 协议来源：client/desktop/im/multidevice.md + config.json（deviceId、lastSeq 游标、
 * sync:resume / sync:read、已读取 max、群成员事件 eventId 去重、重连退避）。
 * 错误码保持设计文档 4 个（IM_INVALID_PARAM / IM_DEVICE_CONFLICT / IM_RESYNC_REQUIRED /
 * IM_UNAUTHORIZED），设备数超限为 limits.maxDevicesPerAccount 的显式扩展码。
 */
export const MULTIDEVICE_ERROR_CODES = {
  INVALID_PARAM: 'IM_INVALID_PARAM',
  DEVICE_CONFLICT: 'IM_DEVICE_CONFLICT',
  RESYNC_REQUIRED: 'IM_RESYNC_REQUIRED',
  UNAUTHORIZED: 'IM_UNAUTHORIZED',
  DEVICE_LIMIT_EXCEEDED: 'IM_DEVICE_LIMIT_EXCEEDED',
} as const;

export type MultiDeviceErrorCode =
  (typeof MULTIDEVICE_ERROR_CODES)[keyof typeof MULTIDEVICE_ERROR_CODES];

export class MultiDeviceError extends Error {
  readonly code: MultiDeviceErrorCode;

  constructor(code: MultiDeviceErrorCode, message: string) {
    super(message);
    this.name = 'MultiDeviceError';
    this.code = code;
  }
}

/** 与 config.json limits 对齐。 */
export const MAX_DEVICES_PER_ACCOUNT = 8;
export const MAX_RESUME_BATCH = 500;

export interface SyncMessage {
  conversationId: string;
  seq: number;
  msgId: string;
  senderId: string;
  msgType: string;
  text: string;
  eventTime: number;
}

export type SyncGroupEventType = 'group.member.added' | 'group.member.removed';

export interface SyncGroupEvent {
  eventId: string;
  type: SyncGroupEventType;
  groupId: string;
  seq: number;
  memberAccount: string;
  timestamp: number;
}

export interface RegisteredDevice {
  accountId: string;
  deviceId: string;
  registeredAt: number;
  lastSeenAt: number;
}

export interface RegisterDeviceResult {
  accountId: string;
  deviceId: string;
  registeredAt: number;
  deviceCount: number;
}

export interface ResumeResult {
  conversationId: string;
  since: number;
  messages: SyncMessage[];
  events: SyncGroupEvent[];
  /** 该账号在该会话的已读位点（多端共享） */
  readSeq: number;
  /** 下一次 resume 应携带的 since */
  lastSeq: number;
  hasMore: boolean;
  resyncRequired: boolean;
}

export interface MarkReadResult {
  conversationId: string;
  accountId: string;
  readSeq: number;
  previousReadSeq: number;
  advanced: boolean;
}

export interface IngestGroupEventResult {
  event: SyncGroupEvent;
  /** true 表示 eventId 已存在（幂等去重，未重复入库） */
  deduped: boolean;
}
