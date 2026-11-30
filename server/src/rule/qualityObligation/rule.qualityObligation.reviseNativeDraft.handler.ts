import { randomUUID } from 'node:crypto';

/**
 * rule.qualityObligation.reviseNativeDraft
 *
 * 修订「质量义务」原生草稿（native draft）。
 * 上游依赖 T-rule.qualityObligation.createDraft 的产出约定：
 *   handler(req) -> resp，回执含 receiptId / idempotencyKey / resultKind。
 *
 * 本文件内分层：handler（入参校验 + 编排） / service（业务） / repo（数据访问）。
 */

export type ResultKind = 'created' | 'revised' | 'replayed';

export interface ReviseNativeDraftRequest {
  /** 目标草稿 id（createDraft 产出） */
  draftId: string;
  /** 幂等键，重复提交返回同一回执 */
  idempotencyKey: string;
  /** 修订后的原生草稿内容（JSON 文本，非空） */
  nativeDraft: string;
  /** 修订说明，可选 */
  note?: string;
  /** 期望版本号，用于乐观并发控制，可选 */
  expectedRevision?: number;
}

export interface ReviseNativeDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export type HandlerResult =
  | { ok: true; data: ReviseNativeDraftResponse }
  | HandlerError;

/** 泛型化类型守卫：入参类型必须泛型，避免收窄失败 */
export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as { ok?: unknown }).ok === false &&
    typeof (v as { code?: unknown }).code === 'string'
  );
}

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface DraftRecord {
  draftId: string;
  nativeDraft: string;
  note?: string;
  revision: number;
  updatedAt: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  revision: number;
  resultKind: ResultKind;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | undefined>;
  save(record: DraftRecord): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined>;
  save(record: ReceiptRecord): Promise<void>;
}

export function createInMemoryDraftRepo(
  seed: readonly DraftRecord[] = [],
): DraftRepo {
  const store = new Map<string, DraftRecord>();
  for (const r of seed) {
    store.set(r.draftId, { ...r });
  }
  return {
    async findById(draftId: string): Promise<DraftRecord | undefined> {
      const found = store.get(draftId);
      return found === undefined ? undefined : { ...found };
    },
    async save(record: DraftRecord): Promise<void> {
      store.set(record.draftId, { ...record });
    },
  };
}

export function createInMemoryReceiptRepo(): ReceiptRepo {
  const store = new Map<string, ReceiptRecord>();
  return {
    async findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined> {
      const found = store.get(key);
      return found === undefined ? undefined : { ...found };
    },
    async save(record: ReceiptRecord): Promise<void> {
      store.set(record.idempotencyKey, { ...record });
    },
  };
}

/* ------------------------------------------------------------------ */
/* 依赖注入                                                            */
/* ------------------------------------------------------------------ */

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  /** 幂等键生成器，默认 randomUUID（两边都是函数，类型一致） */
  newId?: () => string;
  /** 时钟，默认 new Date().toISOString */
  now?: () => string;
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(
  req: unknown,
): { ok: true; value: ReviseNativeDraftRequest } | HandlerError {
  if (req === null || typeof req !== 'object') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const raw = req as Record<string, unknown>;

  if (!isNonEmptyString(raw.draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!isNonEmptyString(raw.nativeDraft)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'nativeDraft is required' };
  }
  if (raw.note !== undefined && typeof raw.note !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'note must be a string' };
  }
  if (
    raw.expectedRevision !== undefined &&
    (typeof raw.expectedRevision !== 'number' ||
      !Number.isInteger(raw.expectedRevision) ||
      raw.expectedRevision < 0)
  ) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'expectedRevision must be a non-negative integer',
    };
  }

  const value: ReviseNativeDraftRequest = {
    draftId: raw.draftId,
    idempotencyKey: raw.idempotencyKey,
    nativeDraft: raw.nativeDraft,
  };
  if (typeof raw.note === 'string') {
    value.note = raw.note;
  }
  if (typeof raw.expectedRevision === 'number') {
    value.expectedRevision = raw.expectedRevision;
  }
  return { ok: true, value };
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

export async function reviseNativeDraft(
  deps: HandlerDeps,
  req: ReviseNativeDraftRequest,
): Promise<HandlerResult> {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date().toISOString());

  // 幂等：同一 idempotencyKey 直接回放回执
  const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(
    req.idempotencyKey,
  );
  if (existingReceipt !== undefined) {
    return {
      ok: true,
      data: {
        receiptId: existingReceipt.receiptId,
        idempotencyKey: existingReceipt.idempotencyKey,
        resultKind: 'replayed',
        draftId: existingReceipt.draftId,
        revision: existingReceipt.revision,
      },
    };
  }

  const draft = await deps.draftRepo.findById(req.draftId);
  if (draft === undefined) {
    return {
      ok: false,
      code: 'DRAFT_NOT_FOUND',
      message: `draft not found: ${req.draftId}`,
    };
  }

  if (
    req.expectedRevision !== undefined &&
    req.expectedRevision !== draft.revision
  ) {
    return {
      ok: false,
      code: 'REVISION_CONFLICT',
      message: `expected revision ${req.expectedRevision} but current is ${draft.revision}`,
    };
  }

  const nextRevision = draft.revision + 1;
  const updated: DraftRecord = {
    draftId: draft.draftId,
    nativeDraft: req.nativeDraft,
    revision: nextRevision,
    updatedAt: now(),
  };
  if (req.note !== undefined) {
    updated.note = req.note;
  }
  await deps.draftRepo.save(updated);

  const receipt: ReceiptRecord = {
    receiptId: newId(),
    idempotencyKey: req.idempotencyKey,
    draftId: updated.draftId,
    revision: nextRevision,
    resultKind: 'revised',
  };
  await deps.receiptRepo.save(receipt);

  return {
    ok: true,
    data: {
      receiptId: receipt.receiptId,
      idempotencyKey: receipt.idempotencyKey,
      resultKind: 'revised',
      draftId: receipt.draftId,
      revision: receipt.revision,
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler 层                                                          */
/* ------------------------------------------------------------------ */

export function createHandler(
  deps: HandlerDeps,
): (req: unknown) => Promise<HandlerResult> {
  return async function handler(req: unknown): Promise<HandlerResult> {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await reviseNativeDraft(deps, validated.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return { ok: false, code: 'INTERNAL_ERROR', message };
    }
  };
}

export const handler = createHandler({
  draftRepo: createInMemoryDraftRepo(),
  receiptRepo: createInMemoryReceiptRepo(),
});
