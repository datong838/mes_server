import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  /** 目标草稿标识 */
  draftId: string;
  /** 幂等键，重复提交返回同一回执 */
  idempotencyKey: string;
  /** 期望的草稿版本号，用于乐观并发控制 */
  expectedVersion: number;
  /** 采样方法可用性草稿的修订内容 */
  patch: {
    samplingMethodCode?: string;
    availabilityScope?: string;
    effectiveFrom?: string;
    effectiveTo?: string;
    remark?: string;
  };
  /** 操作人 */
  operatorId: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  version: number;
  samplingMethodCode: string;
  availabilityScope: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  remark: string | null;
  updatedAt: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface ReviseDraftRepo {
  findDraft(draftId: string): Promise<DraftRecord | undefined>;
  saveDraft(draft: DraftRecord): Promise<void>;
  findReceipt(idempotencyKey: string): Promise<ReceiptRecord | undefined>;
  saveReceipt(receipt: ReceiptRecord): Promise<void>;
}

export interface ReviseDraftDeps {
  repo: ReviseDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function isValidDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function fingerprint(input: ReviseDraftRequest): string {
  const normalized = JSON.stringify({
    draftId: input.draftId,
    expectedVersion: input.expectedVersion,
    operatorId: input.operatorId,
    patch: {
      samplingMethodCode: input.patch.samplingMethodCode ?? null,
      availabilityScope: input.patch.availabilityScope ?? null,
      effectiveFrom: input.patch.effectiveFrom ?? null,
      effectiveTo: input.patch.effectiveTo ?? null,
      remark: input.patch.remark ?? null,
    },
  });
  let hash = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  return `fp_${hash.toString(16)}`;
}

export function validateReviseDraftRequest(raw: unknown): HandlerResult<ReviseDraftRequest> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const { draftId, idempotencyKey, expectedVersion, patch, operatorId } = raw;
  if (!isNonEmptyString(draftId, 64) || !ID_PATTERN.test(draftId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'draftId is invalid', details: { field: 'draftId' } } };
  }
  if (!isNonEmptyString(idempotencyKey, 128)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid', details: { field: 'idempotencyKey' } } };
  }
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer', details: { field: 'expectedVersion' } } };
  }
  if (!isNonEmptyString(operatorId, 64)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is invalid', details: { field: 'operatorId' } } };
  }
  if (!isPlainObject(patch)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must be an object', details: { field: 'patch' } } };
  }

  const normalizedPatch: ReviseDraftRequest['patch'] = {};
  if (patch.samplingMethodCode !== undefined) {
    if (!isNonEmptyString(patch.samplingMethodCode, 64) || !CODE_PATTERN.test(patch.samplingMethodCode)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.samplingMethodCode is invalid', details: { field: 'patch.samplingMethodCode' } } };
    }
    normalizedPatch.samplingMethodCode = patch.samplingMethodCode;
  }
  if (patch.availabilityScope !== undefined) {
    if (!isNonEmptyString(patch.availabilityScope, 128)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.availabilityScope is invalid', details: { field: 'patch.availabilityScope' } } };
    }
    normalizedPatch.availabilityScope = patch.availabilityScope;
  }
  if (patch.effectiveFrom !== undefined) {
    if (typeof patch.effectiveFrom !== 'string' || !isValidDate(patch.effectiveFrom)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.effectiveFrom must be YYYY-MM-DD', details: { field: 'patch.effectiveFrom' } } };
    }
    normalizedPatch.effectiveFrom = patch.effectiveFrom;
  }
  if (patch.effectiveTo !== undefined) {
    if (typeof patch.effectiveTo !== 'string' || !isValidDate(patch.effectiveTo)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.effectiveTo must be YYYY-MM-DD', details: { field: 'patch.effectiveTo' } } };
    }
    normalizedPatch.effectiveTo = patch.effectiveTo;
  }
  if (patch.remark !== undefined) {
    if (typeof patch.remark !== 'string' || patch.remark.length > 512) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.remark is invalid', details: { field: 'patch.remark' } } };
    }
    normalizedPatch.remark = patch.remark;
  }
  if (Object.keys(normalizedPatch).length === 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field', details: { field: 'patch' } } };
  }

  return {
    ok: true,
    value: {
      draftId,
      idempotencyKey,
      expectedVersion,
      operatorId,
      patch: normalizedPatch,
    },
  };
}

export function createReviseDraftHandler(deps: ReviseDraftDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function handler(raw: unknown): Promise<HandlerResult<ReviseDraftResponse>> {
    const validated = validateReviseDraftRequest(raw);
    if (!validated.ok) return validated;
    const req = validated.value;
    const requestFingerprint = fingerprint(req);

    const existingReceipt = await deps.repo.findReceipt(req.idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.requestFingerprint !== requestFingerprint) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used with a different payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, value: existingReceipt.response };
    }

    const draft = await deps.repo.findDraft(req.draftId);
    if (!draft) {
      return {
        ok: false,
        error: { code: 'DRAFT_NOT_FOUND', message: 'draft not found', details: { draftId: req.draftId } },
      };
    }
    if (draft.version !== req.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'draft version mismatch',
          details: { expectedVersion: req.expectedVersion, actualVersion: draft.version },
        },
      };
    }

    const nextEffectiveFrom = req.patch.effectiveFrom ?? draft.effectiveFrom;
    const nextEffectiveTo = req.patch.effectiveTo ?? draft.effectiveTo;
    if (nextEffectiveTo !== null && nextEffectiveTo < nextEffectiveFrom) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'effectiveTo must not be earlier than effectiveFrom',
          details: { field: 'patch.effectiveTo' },
        },
      };
    }

    const revisedAt = now().toISOString();
    const updated: DraftRecord = {
      ...draft,
      samplingMethodCode: req.patch.samplingMethodCode ?? draft.samplingMethodCode,
      availabilityScope: req.patch.availabilityScope ?? draft.availabilityScope,
      effectiveFrom: nextEffectiveFrom,
      effectiveTo: nextEffectiveTo,
      remark: req.patch.remark ?? draft.remark,
      version: draft.version + 1,
      updatedAt: revisedAt,
    };
    await deps.repo.saveDraft(updated);

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: req.idempotencyKey,
      resultKind: 'revised',
      draftId: updated.draftId,
      version: updated.version,
      revisedAt,
    };
    await deps.repo.saveReceipt({
      receiptId: response.receiptId,
      idempotencyKey: req.idempotencyKey,
      draftId: updated.draftId,
      requestFingerprint,
      response,
    });

    return { ok: true, value: response };
  };
}

export class InMemoryReviseDraftRepo implements ReviseDraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly receipts = new Map<string, ReceiptRecord>();

  seedDraft(draft: DraftRecord): void {
    this.drafts.set(draft.draftId, { ...draft });
  }

  async findDraft(draftId: string): Promise<DraftRecord | undefined> {
    const found = this.drafts.get(draftId);
    return found ? { ...found } : undefined;
  }

  async saveDraft(draft: DraftRecord): Promise<void> {
    this.drafts.set(draft.draftId, { ...draft });
  }

  async findReceipt(idempotencyKey: string): Promise<ReceiptRecord | undefined> {
    const found = this.receipts.get(idempotencyKey);
    return found ? { ...found, response: { ...found.response } } : undefined;
  }

  async saveReceipt(receipt: ReceiptRecord): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, { ...receipt, response: { ...receipt.response } });
  }
}
