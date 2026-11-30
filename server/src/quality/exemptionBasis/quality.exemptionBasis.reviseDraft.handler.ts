import { randomUUID } from 'node:crypto';

/** 修订草稿请求 */
export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    basisText?: string;
    basisCode?: string;
    remark?: string;
  };
  operatorId: string;
}

/** 修订草稿响应 */
export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revised' | 'replayed';
  draftId: string;
  version: number;
  updatedAt: string;
}

/** 草稿存储记录 */
export interface ExemptionBasisDraftRecord {
  draftId: string;
  version: number;
  basisText: string;
  basisCode: string;
  remark: string;
  updatedAt: string;
}

/** 幂等回执记录 */
export interface ReviseReceiptRecord {
  idempotencyKey: string;
  draftId: string;
  receiptId: string;
  version: number;
  updatedAt: string;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
}

export type HandlerResult =
  | { ok: true; value: ReviseDraftResponse }
  | { ok: false; error: HandlerError };

/** 数据访问层 */
export interface ReviseDraftRepo {
  getDraft(draftId: string): Promise<ExemptionBasisDraftRecord | undefined>;
  saveDraft(record: ExemptionBasisDraftRecord): Promise<void>;
  getReceipt(idempotencyKey: string): Promise<ReviseReceiptRecord | undefined>;
  saveReceipt(record: ReviseReceiptRecord): Promise<void>;
}

export interface HandlerDeps {
  repo: ReviseDraftRepo;
  newId?: () => string;
  now?: () => Date;
}

/** 泛型类型守卫：入参泛型化，避免收窄失败 */
export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateRequest(req: unknown): HandlerError | ReviseDraftRequest {
  if (!isPlainObject(req)) {
    return { code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const draftId = req['draftId'];
  const idempotencyKey = req['idempotencyKey'];
  const expectedVersion = req['expectedVersion'];
  const operatorId = req['operatorId'];
  const patch = req['patch'];

  if (!isNonEmptyString(draftId)) {
    return { code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a non-negative integer' };
  }
  if (!isNonEmptyString(operatorId)) {
    return { code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (!isPlainObject(patch)) {
    return { code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }

  const basisText = patch['basisText'];
  const basisCode = patch['basisCode'];
  const remark = patch['remark'];

  if (basisText !== undefined && !isNonEmptyString(basisText)) {
    return { code: 'INVALID_ARGUMENT', message: 'patch.basisText must be a non-empty string' };
  }
  if (basisCode !== undefined && !isNonEmptyString(basisCode)) {
    return { code: 'INVALID_ARGUMENT', message: 'patch.basisCode must be a non-empty string' };
  }
  if (remark !== undefined && typeof remark !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'patch.remark must be a string' };
  }
  if (basisText === undefined && basisCode === undefined && remark === undefined) {
    return { code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' };
  }

  const normalized: ReviseDraftRequest = {
    draftId,
    idempotencyKey,
    expectedVersion,
    operatorId,
    patch: {},
  };
  if (basisText !== undefined) {
    normalized.patch.basisText = basisText;
  }
  if (basisCode !== undefined) {
    normalized.patch.basisCode = basisCode;
  }
  if (remark !== undefined) {
    normalized.patch.remark = remark;
  }
  return normalized;
}

/** 业务层：修订草稿 */
export async function reviseDraft(
  req: ReviseDraftRequest,
  deps: HandlerDeps,
): Promise<HandlerResult> {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  const existingReceipt = await deps.repo.getReceipt(req.idempotencyKey);
  if (existingReceipt) {
    if (existingReceipt.draftId !== req.draftId) {
      return {
        ok: false,
        error: { code: 'IDEMPOTENCY_CONFLICT', message: 'idempotencyKey reused for another draft' },
      };
    }
    return {
      ok: true,
      value: {
        receiptId: existingReceipt.receiptId,
        idempotencyKey: existingReceipt.idempotencyKey,
        resultKind: 'replayed',
        draftId: existingReceipt.draftId,
        version: existingReceipt.version,
        updatedAt: existingReceipt.updatedAt,
      },
    };
  }

  const draft = await deps.repo.getDraft(req.draftId);
  if (!draft) {
    return { ok: false, error: { code: 'DRAFT_NOT_FOUND', message: 'draft not found' } };
  }
  if (draft.version !== req.expectedVersion) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: `expected version ${req.expectedVersion} but current is ${draft.version}`,
      },
    };
  }

  const updatedAt = now().toISOString();
  const nextVersion = draft.version + 1;
  const updated: ExemptionBasisDraftRecord = {
    draftId: draft.draftId,
    version: nextVersion,
    basisText: req.patch.basisText ?? draft.basisText,
    basisCode: req.patch.basisCode ?? draft.basisCode,
    remark: req.patch.remark ?? draft.remark,
    updatedAt,
  };
  await deps.repo.saveDraft(updated);

  const receiptId = newId();
  await deps.repo.saveReceipt({
    idempotencyKey: req.idempotencyKey,
    draftId: req.draftId,
    receiptId,
    version: nextVersion,
    updatedAt,
  });

  return {
    ok: true,
    value: {
      receiptId,
      idempotencyKey: req.idempotencyKey,
      resultKind: 'revised',
      draftId: req.draftId,
      version: nextVersion,
      updatedAt,
    },
  };
}

/** handler：入参校验 + 编排 */
export async function handler(req: unknown, deps: HandlerDeps): Promise<HandlerResult> {
  const validated = validateRequest(req);
  if (isHandlerError(validated)) {
    return { ok: false, error: validated };
  }
  return reviseDraft(validated, deps);
}

export default handler;
