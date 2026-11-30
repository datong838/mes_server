import { randomUUID } from 'node:crypto';

/**
 * delivery.changeApprovedNotice
 *
 * 变更已批准通知：当一条 delivery 变更单被批准后，向相关方发出通知。
 * 分层：handler（入参校验 + 编排） / service（业务） / repo（数据访问）。
 * 本文件内合并三层，但保持明确的输入校验与错误码。
 */

export type ChangeApprovedNoticeChannel = 'email' | 'sms' | 'inapp';

export interface ChangeApprovedNoticeRequest {
  /** 变更单 ID */
  changeId: string;
  /** 批准人 */
  approvedBy: string;
  /** 通知渠道 */
  channels: ChangeApprovedNoticeChannel[];
  /** 幂等键（同一变更单重复提交应返回同一结果） */
  idempotencyKey: string;
  /** 可选备注 */
  remark?: string;
}

export interface ChangeApprovedNoticeResponse {
  noticeId: string;
  changeId: string;
  status: 'sent' | 'duplicate';
  channels: ChangeApprovedNoticeChannel[];
  createdAt: string;
}

export type DeliveryErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CHANGE_NOT_FOUND'
  | 'CHANGE_NOT_APPROVED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export class DeliveryError extends Error {
  readonly code: DeliveryErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: DeliveryErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DeliveryError';
    this.code = code;
    this.details = details;
  }
}

export interface ChangeRecord {
  changeId: string;
  status: 'draft' | 'pending' | 'approved' | 'rejected';
  approvedBy?: string;
}

export interface NoticeRecord {
  noticeId: string;
  changeId: string;
  idempotencyKey: string;
  channels: ChangeApprovedNoticeChannel[];
  createdAt: string;
}

/** repo 层：数据访问抽象（由调用方注入真实实现，测试用内存实现） */
export interface DeliveryRepo {
  getChange(changeId: string): Promise<ChangeRecord | null>;
  findNoticeByIdempotencyKey(idempotencyKey: string): Promise<NoticeRecord | null>;
  insertNotice(record: NoticeRecord): Promise<void>;
}

const VALID_CHANNELS: ReadonlySet<string> = new Set(['email', 'sms', 'inapp']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** handler 层：入参校验 */
export function validateRequest(input: unknown): ChangeApprovedNoticeRequest {
  if (typeof input !== 'object' || input === null) {
    throw new DeliveryError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.changeId)) {
    throw new DeliveryError('INVALID_ARGUMENT', 'changeId is required');
  }
  if (!isNonEmptyString(raw.approvedBy)) {
    throw new DeliveryError('INVALID_ARGUMENT', 'approvedBy is required');
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    throw new DeliveryError('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (!Array.isArray(raw.channels) || raw.channels.length === 0) {
    throw new DeliveryError('INVALID_ARGUMENT', 'channels must be a non-empty array');
  }
  const channels: ChangeApprovedNoticeChannel[] = [];
  for (const c of raw.channels) {
    if (typeof c !== 'string' || !VALID_CHANNELS.has(c)) {
      throw new DeliveryError('INVALID_ARGUMENT', `invalid channel: ${String(c)}`);
    }
    if (!channels.includes(c as ChangeApprovedNoticeChannel)) {
      channels.push(c as ChangeApprovedNoticeChannel);
    }
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    throw new DeliveryError('INVALID_ARGUMENT', 'remark must be a string');
  }

  return {
    changeId: raw.changeId,
    approvedBy: raw.approvedBy,
    channels,
    idempotencyKey: raw.idempotencyKey,
    ...(raw.remark !== undefined ? { remark: raw.remark } : {}),
  };
}

/** service 层：业务编排 */
export class ChangeApprovedNoticeService {
  constructor(private readonly repo: DeliveryRepo) {}

  async execute(req: ChangeApprovedNoticeRequest): Promise<ChangeApprovedNoticeResponse> {
    const existing = await this.repo.findNoticeByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      if (existing.changeId !== req.changeId) {
        throw new DeliveryError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used for a different change',
          { idempotencyKey: req.idempotencyKey, existingChangeId: existing.changeId },
        );
      }
      return {
        noticeId: existing.noticeId,
        changeId: existing.changeId,
        status: 'duplicate',
        channels: existing.channels,
        createdAt: existing.createdAt,
      };
    }

    const change = await this.repo.getChange(req.changeId);
    if (!change) {
      throw new DeliveryError('CHANGE_NOT_FOUND', `change not found: ${req.changeId}`);
    }
    if (change.status !== 'approved') {
      throw new DeliveryError(
        'CHANGE_NOT_APPROVED',
        `change ${req.changeId} is not approved (status=${change.status})`,
      );
    }

    const record: NoticeRecord = {
      noticeId: randomUUID(),
      changeId: req.changeId,
      idempotencyKey: req.idempotencyKey,
      channels: req.channels,
      createdAt: new Date().toISOString(),
    };
    await this.repo.insertNotice(record);

    return {
      noticeId: record.noticeId,
      changeId: record.changeId,
      status: 'sent',
      channels: record.channels,
      createdAt: record.createdAt,
    };
  }
}

/** handler 层：对外入口 */
export async function changeApprovedNoticeHandler(
  input: unknown,
  repo: DeliveryRepo,
): Promise<ChangeApprovedNoticeResponse> {
  const req = validateRequest(input);
  const service = new ChangeApprovedNoticeService(repo);
  return service.execute(req);
}

export default changeApprovedNoticeHandler;
