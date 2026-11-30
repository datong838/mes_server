import { randomUUID } from 'node:crypto';

/** 库存盘点单草稿的修订请求（与冻结契约 inventory.count.reviseDraft.request 对齐） */
export interface ReviseDraftRequest {
  /** 盘点单草稿 ID */
  draftId: string;
  /** 幂等键，重复提交返回同一结果 */
  idempotencyKey: string;
  /** 修订后的行项目（可选，缺省表示仅修订表头） */
  lines?: ReviseDraftLine[];
  /** 修订后的备注 */
  remark?: string;
  /** 操作人 */
  operatorId: string;
}

export interface ReviseDraftLine {
  skuId: string;
  /** 账面数量 */
  bookQty: number;
  /** 实盘数量 */
  countedQty: number;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revised' | 'replayed';
  draftId: string;
  revision: number;
  updatedAt: string;
}

export type InventoryErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_LOCKED'
  | 'IDEMPOTENCY_CONFLICT';

export interface InventoryError {
  code: InventoryErrorCode;
  message: string;
}

export type HandlerResult<T> = { ok: true; value: T } | { ok: false; error: InventoryError };

/** 泛型类型守卫：入参必须泛型化，避免收窄失败 */
export function isInventoryError<T>(v: T | InventoryError): v is InventoryError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

/** 草稿存储记录 */
export interface DraftRecord {
  draftId: string;
  status: 'draft' | 'locked';
  revision: number;
  lines: ReviseDraftLine[];
  remark: string;
  updatedAt: string;
}

/** 幂等记录 */
export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface ReviseDraftDeps {
  findDraft(draftId: string): Promise<DraftRecord | null>;
  saveDraft(record: DraftRecord): Promise<void>;
  findIdempotency(key: string): Promise<IdempotencyRecord | null>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
  newId?: () => string;
  now?: () => Date;
}

function fingerprint(req: ReviseDraftRequest): string {
  const lines = (req.lines ?? [])
    .map((l) => `${l.skuId}:${l.bookQty}:${l.countedQty}`)
    .join('|');
  return `${req.draftId}#${req.operatorId}#${req.remark ?? ''}#${lines}`;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validateRequest(req: unknown): HandlerResult<ReviseDraftRequest> {
  if (req == null || typeof req !== 'object') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const body = req as Partial<ReviseDraftRequest>;
  if (!isNonEmptyString(body.draftId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' } };
  }
  if (!isNonEmptyString(body.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  if (!isNonEmptyString(body.operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required' } };
  }
  if (body.remark !== undefined && typeof body.remark !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string' } };
  }
  if (body.lines !== undefined) {
    if (!Array.isArray(body.lines)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'lines must be an array' } };
    }
    for (const line of body.lines) {
      if (line == null || typeof line !== 'object') {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'line must be an object' } };
      }
      const l = line as Partial<ReviseDraftLine>;
      if (!isNonEmptyString(l.skuId)) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'line.skuId is required' } };
      }
      if (!isFiniteNumber(l.bookQty) || l.bookQty < 0) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'line.bookQty must be a non-negative number' } };
      }
      if (!isFiniteNumber(l.countedQty) || l.countedQty < 0) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'line.countedQty must be a non-negative number' } };
      }
    }
  }
  return {
    ok: true,
    value: {
      draftId: body.draftId,
      idempotencyKey: body.idempotencyKey,
      operatorId: body.operatorId,
      remark: body.remark,
      lines: body.lines,
    },
  };
}

/** 业务：修订草稿 */
export async function reviseDraft(
  req: ReviseDraftRequest,
  deps: ReviseDraftDeps,
): Promise<HandlerResult<ReviseDraftResponse>> {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  const existing = await deps.findIdempotency(req.idempotencyKey);
  if (existing !== null) {
    if (existing.requestFingerprint !== fingerprint(req)) {
      return {
        ok: false,
        error: { code: 'IDEMPOTENCY_CONFLICT', message: 'idempotencyKey reused with different payload' },
      };
    }
    return { ok: true, value: { ...existing.response, resultKind: 'replayed' } };
  }

  const draft = await deps.findDraft(req.draftId);
  if (draft === null) {
    return { ok: false, error: { code: 'DRAFT_NOT_FOUND', message: `draft ${req.draftId} not found` } };
  }
  if (draft.status === 'locked') {
    return { ok: false, error: { code: 'DRAFT_LOCKED', message: `draft ${req.draftId} is locked` } };
  }

  const updatedAt = now().toISOString();
  const updated: DraftRecord = {
    draftId: draft.draftId,
    status: draft.status,
    revision: draft.revision + 1,
    lines: req.lines !== undefined ? req.lines.map((l) => ({ ...l })) : draft.lines,
    remark: req.remark !== undefined ? req.remark : draft.remark,
    updatedAt,
  };
  await deps.saveDraft(updated);

  const response: ReviseDraftResponse = {
    receiptId: newId(),
    idempotencyKey: req.idempotencyKey,
    resultKind: 'revised',
    draftId: updated.draftId,
    revision: updated.revision,
    updatedAt,
  };
  await deps.saveIdempotency({
    idempotencyKey: req.idempotencyKey,
    requestFingerprint: fingerprint(req),
    response,
  });
  return { ok: true, value: response };
}

/** handler：入参校验 + 编排 */
export async function handler(
  req: unknown,
  deps: ReviseDraftDeps,
): Promise<HandlerResult<ReviseDraftResponse>> {
  const validated = validateRequest(req);
  if (!validated.ok) {
    return validated;
  }
  return reviseDraft(validated.value, deps);
}

export default handler;
