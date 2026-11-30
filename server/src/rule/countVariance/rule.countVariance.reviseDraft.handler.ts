import { randomUUID } from 'node:crypto';

/**
 * rule.countVariance.reviseDraft
 *
 * 修订（revise）一张已存在的 countVariance 草稿。
 * 分层：handler（校验 + 编排） / service（业务规则） / repo（内存数据访问）。
 * 上游依赖：rule.countVariance.createDraft 产出的草稿（draftId）。
 */

export type ResultKind = 'revised' | 'rejected';

export interface ReviseDraftRequest {
  /** 目标草稿 ID（由 createDraft 产出） */
  draftId: string;
  /** 幂等键，重复提交返回同一回执 */
  idempotencyKey: string;
  /** 期望修订的版本号，用于乐观并发控制 */
  expectedVersion: number;
  /** 修订后的差异阈值（>= 0） */
  varianceThreshold?: number;
  /** 修订后的备注 */
  remark?: string;
  /** 操作人 */
  operatorId: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  errorCode?: string;
  message?: string;
}

export interface DraftRecord {
  draftId: string;
  version: number;
  varianceThreshold: number;
  remark: string;
  status: 'draft' | 'revised';
  updatedBy: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
}

/** 错误码 */
export const ErrorCodes = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  DRAFT_NOT_FOUND: 'DRAFT_NOT_FOUND',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  DRAFT_NOT_EDITABLE: 'DRAFT_NOT_EDITABLE',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/** repo 层：内存实现，便于测试注入 */
export interface ReviseDraftRepo {
  findDraft(draftId: string): DraftRecord | undefined;
  saveDraft(record: DraftRecord): void;
  findReceipt(idempotencyKey: string): ReceiptRecord | undefined;
  saveReceipt(record: ReceiptRecord): void;
}

export function createInMemoryRepo(): ReviseDraftRepo {
  const drafts = new Map<string, DraftRecord>();
  const receipts = new Map<string, ReceiptRecord>();
  return {
    findDraft(draftId) {
      return drafts.get(draftId);
    },
    saveDraft(record) {
      drafts.set(record.draftId, record);
    },
    findReceipt(idempotencyKey) {
      return receipts.get(idempotencyKey);
    },
    saveReceipt(record) {
      receipts.set(record.idempotencyKey, record);
    },
  };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function reject(
  idempotencyKey: string,
  draftId: string,
  errorCode: ErrorCode,
  message: string,
): ReviseDraftResponse {
  return {
    receiptId: randomUUID(),
    idempotencyKey,
    resultKind: 'rejected',
    draftId,
    version: 0,
    errorCode,
    message,
  };
}

/** 入参校验：返回 null 表示通过，否则返回错误描述 */
function validate(req: unknown): { ok: true; value: ReviseDraftRequest } | { ok: false; errorCode: ErrorCode; message: string } {
  if (typeof req !== 'object' || req === null) {
    return { ok: false, errorCode: ErrorCodes.INVALID_ARGUMENT, message: 'request must be an object' };
  }
  const r = req as Record<string, unknown>;
  if (!isNonEmptyString(r.draftId)) {
    return { ok: false, errorCode: ErrorCodes.INVALID_ARGUMENT, message: 'draftId is required' };
  }
  if (!isNonEmptyString(r.idempotencyKey)) {
    return { ok: false, errorCode: ErrorCodes.INVALID_ARGUMENT, message: 'idempotencyKey is required' };
  }
  if (!isNonEmptyString(r.operatorId)) {
    return { ok: false, errorCode: ErrorCodes.INVALID_ARGUMENT, message: 'operatorId is required' };
  }
  if (!isFiniteNumber(r.expectedVersion) || !Number.isInteger(r.expectedVersion) || r.expectedVersion < 0) {
    return { ok: false, errorCode: ErrorCodes.INVALID_ARGUMENT, message: 'expectedVersion must be a non-negative integer' };
  }
  if (r.varianceThreshold !== undefined) {
    if (!isFiniteNumber(r.varianceThreshold) || r.varianceThreshold < 0) {
      return { ok: false, errorCode: ErrorCodes.INVALID_ARGUMENT, message: 'varianceThreshold must be a non-negative number' };
    }
  }
  if (r.remark !== undefined && typeof r.remark !== 'string') {
    return { ok: false, errorCode: ErrorCodes.INVALID_ARGUMENT, message: 'remark must be a string' };
  }
  return {
    ok: true,
    value: {
      draftId: r.draftId,
      idempotencyKey: r.idempotencyKey,
      expectedVersion: r.expectedVersion,
      varianceThreshold: r.varianceThreshold as number | undefined,
      remark: r.remark as string | undefined,
      operatorId: r.operatorId,
    },
  };
}

/** service 层：业务编排 */
export function reviseDraft(req: unknown, repo: ReviseDraftRepo): ReviseDraftResponse {
  const validated = validate(req);
  if (!validated.ok) {
    const raw = (typeof req === 'object' && req !== null ? req : {}) as Record<string, unknown>;
    const idem = isNonEmptyString(raw.idempotencyKey) ? raw.idempotencyKey : '';
    const draftId = isNonEmptyString(raw.draftId) ? raw.draftId : '';
    return reject(idem, draftId, validated.errorCode, validated.message);
  }
  const input = validated.value;

  // 幂等：同一 idempotencyKey 直接返回既有回执
  const existingReceipt = repo.findReceipt(input.idempotencyKey);
  if (existingReceipt) {
    return {
      receiptId: existingReceipt.receiptId,
      idempotencyKey: existingReceipt.idempotencyKey,
      resultKind: existingReceipt.resultKind,
      draftId: existingReceipt.draftId,
      version: existingReceipt.version,
    };
  }

  const draft = repo.findDraft(input.draftId);
  if (!draft) {
    return reject(input.idempotencyKey, input.draftId, ErrorCodes.DRAFT_NOT_FOUND, `draft ${input.draftId} not found`);
  }
  if (draft.status !== 'draft') {
    return reject(input.idempotencyKey, input.draftId, ErrorCodes.DRAFT_NOT_EDITABLE, `draft ${input.draftId} is not editable`);
  }
  if (draft.version !== input.expectedVersion) {
    return reject(
      input.idempotencyKey,
      input.draftId,
      ErrorCodes.VERSION_CONFLICT,
      `expected version ${input.expectedVersion} but current is ${draft.version}`,
    );
  }

  const nextVersion = draft.version + 1;
  const updated: DraftRecord = {
    draftId: draft.draftId,
    version: nextVersion,
    varianceThreshold: input.varianceThreshold !== undefined ? input.varianceThreshold : draft.varianceThreshold,
    remark: input.remark !== undefined ? input.remark : draft.remark,
    status: 'revised',
    updatedBy: input.operatorId,
  };
  repo.saveDraft(updated);

  const receipt: ReceiptRecord = {
    receiptId: randomUUID(),
    idempotencyKey: input.idempotencyKey,
    resultKind: 'revised',
    draftId: updated.draftId,
    version: updated.version,
  };
  repo.saveReceipt(receipt);

  return {
    receiptId: receipt.receiptId,
    idempotencyKey: receipt.idempotencyKey,
    resultKind: receipt.resultKind,
    draftId: receipt.draftId,
    version: receipt.version,
  };
}

/** 默认 repo 单例（生产装配点） */
const defaultRepo = createInMemoryRepo();

/** handler 层：对外入口 */
export function handler(req: unknown): ReviseDraftResponse {
  return reviseDraft(req, defaultRepo);
}

export default handler;
