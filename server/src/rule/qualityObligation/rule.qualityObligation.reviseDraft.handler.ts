import { randomUUID } from 'node:crypto';

/**
 * rule.qualityObligation.reviseDraft
 *
 * 修订质量义务草稿。依赖 createDraft 产出的草稿（内存仓储模拟）。
 * 分层：handler（校验+编排） / service（业务规则） / repo（数据访问）合并于本文件，
 * 但每层职责边界清晰，错误码显式。
 */

export type ResultKind = 'revised' | 'noop';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    title?: string;
    description?: string;
    obligationType?: string;
    severity?: 'low' | 'medium' | 'high' | 'critical';
    effectiveFrom?: string;
    effectiveTo?: string | null;
  };
  operatorId: string;
}

export interface ReviseDraftResponse {
  ok: boolean;
  code: string;
  message?: string;
  receiptId?: string;
  idempotencyKey?: string;
  resultKind?: ResultKind;
  draftId?: string;
  version?: number;
}

export interface QualityObligationDraft {
  draftId: string;
  title: string;
  description: string;
  obligationType: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  effectiveFrom: string;
  effectiveTo: string | null;
  version: number;
  status: 'draft' | 'revised';
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestHash: string;
  receiptId: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
}

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface DraftRepo {
  findById(draftId: string): QualityObligationDraft | undefined;
  save(draft: QualityObligationDraft): void;
}

export interface IdempotencyRepo {
  find(key: string): IdempotencyRecord | undefined;
  save(record: IdempotencyRecord): void;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly store = new Map<string, QualityObligationDraft>();

  findById(draftId: string): QualityObligationDraft | undefined {
    return this.store.get(draftId);
  }

  save(draft: QualityObligationDraft): void {
    this.store.set(draft.draftId, { ...draft });
  }
}

export class InMemoryIdempotencyRepo implements IdempotencyRepo {
  private readonly store = new Map<string, IdempotencyRecord>();

  find(key: string): IdempotencyRecord | undefined {
    return this.store.get(key);
  }

  save(record: IdempotencyRecord): void {
    this.store.set(record.idempotencyKey, { ...record });
  }
}

/* ------------------------------------------------------------------ */
/* 错误码                                                              */
/* ------------------------------------------------------------------ */

export const ErrorCodes = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  DRAFT_NOT_FOUND: 'DRAFT_NOT_FOUND',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  EMPTY_PATCH: 'EMPTY_PATCH',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/* ------------------------------------------------------------------ */
/* 校验工具                                                            */
/* ------------------------------------------------------------------ */

const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isIsoDate(v: unknown): v is string {
  if (typeof v !== 'string' || v.trim().length === 0) return false;
  const t = Date.parse(v);
  return Number.isFinite(t);
}

function fail(code: ErrorCode, message: string): ReviseDraftResponse {
  return { ok: false, code, message };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function hashRequest(req: ReviseDraftRequest): string {
  return stableStringify({
    draftId: req.draftId,
    expectedVersion: req.expectedVersion,
    patch: req.patch,
    operatorId: req.operatorId,
  });
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

export interface ReviseDraftDeps {
  draftRepo: DraftRepo;
  idempotencyRepo: IdempotencyRepo;
  now?: () => Date;
  newReceiptId?: () => string;
}

export class ReviseDraftService {
  private readonly draftRepo: DraftRepo;
  private readonly idempotencyRepo: IdempotencyRepo;
  private readonly now: () => Date;
  private readonly newReceiptId: () => string;

  constructor(deps: ReviseDraftDeps) {
    this.draftRepo = deps.draftRepo;
    this.idempotencyRepo = deps.idempotencyRepo;
    this.now = deps.now ?? (() => new Date());
    this.newReceiptId = deps.newReceiptId ?? (() => randomUUID());
  }

  revise(req: ReviseDraftRequest): ReviseDraftResponse {
    const requestHash = hashRequest(req);

    // 幂等：同 key 同请求直接回放；同 key 不同请求冲突
    const existing = this.idempotencyRepo.find(req.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        return fail(ErrorCodes.IDEMPOTENCY_CONFLICT, 'idempotencyKey reused with different payload');
      }
      return {
        ok: true,
        code: 'OK',
        receiptId: existing.receiptId,
        idempotencyKey: existing.idempotencyKey,
        resultKind: existing.resultKind,
        draftId: existing.draftId,
        version: existing.version,
      };
    }

    const draft = this.draftRepo.findById(req.draftId);
    if (!draft) {
      return fail(ErrorCodes.DRAFT_NOT_FOUND, `draft ${req.draftId} not found`);
    }

    if (draft.version !== req.expectedVersion) {
      return fail(
        ErrorCodes.VERSION_CONFLICT,
        `expected version ${req.expectedVersion} but current is ${draft.version}`,
      );
    }

    const patch = req.patch;
    const next: QualityObligationDraft = {
      ...draft,
      title: patch.title !== undefined ? patch.title : draft.title,
      description: patch.description !== undefined ? patch.description : draft.description,
      obligationType: patch.obligationType !== undefined ? patch.obligationType : draft.obligationType,
      severity: patch.severity !== undefined ? patch.severity : draft.severity,
      effectiveFrom: patch.effectiveFrom !== undefined ? patch.effectiveFrom : draft.effectiveFrom,
      effectiveTo: patch.effectiveTo !== undefined ? patch.effectiveTo : draft.effectiveTo,
      version: draft.version + 1,
      status: 'revised',
      updatedAt: this.now().toISOString(),
    };

    if (next.effectiveTo !== null && Date.parse(next.effectiveTo) < Date.parse(next.effectiveFrom)) {
      return fail(ErrorCodes.INVALID_ARGUMENT, 'effectiveTo must not be earlier than effectiveFrom');
    }

    this.draftRepo.save(next);

    const receiptId = this.newReceiptId();
    const resultKind: ResultKind = 'revised';
    this.idempotencyRepo.save({
      idempotencyKey: req.idempotencyKey,
      requestHash,
      receiptId,
      resultKind,
      draftId: next.draftId,
      version: next.version,
    });

    return {
      ok: true,
      code: 'OK',
      receiptId,
      idempotencyKey: req.idempotencyKey,
      resultKind,
      draftId: next.draftId,
      version: next.version,
    };
  }
}

/* ------------------------------------------------------------------ */
/* handler 层：入参校验 + 编排                                          */
/* ------------------------------------------------------------------ */

export interface HandlerDeps {
  draftRepo?: DraftRepo;
  idempotencyRepo?: IdempotencyRepo;
  now?: () => Date;
  newReceiptId?: () => string;
}

export function validateRequest(input: unknown): { ok: true; value: ReviseDraftRequest } | { ok: false; response: ReviseDraftResponse } {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, response: fail(ErrorCodes.INVALID_ARGUMENT, 'request must be an object') };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.draftId)) {
    return { ok: false, response: fail(ErrorCodes.INVALID_ARGUMENT, 'draftId is required') };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, response: fail(ErrorCodes.INVALID_ARGUMENT, 'idempotencyKey is required') };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, response: fail(ErrorCodes.INVALID_ARGUMENT, 'operatorId is required') };
  }
  if (typeof raw.expectedVersion !== 'number' || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 0) {
    return { ok: false, response: fail(ErrorCodes.INVALID_ARGUMENT, 'expectedVersion must be a non-negative integer') };
  }
  if (typeof raw.patch !== 'object' || raw.patch === null || Array.isArray(raw.patch)) {
    return { ok: false, response: fail(ErrorCodes.INVALID_ARGUMENT, 'patch must be an object') };
  }

  const patchRaw = raw.patch as Record<string, unknown>;
  const patch: ReviseDraftRequest['patch'] = {};
  let touched = 0;

  if (patchRaw.title !== undefined) {
    if (!isNonEmptyString(patchRaw.title)) {
      return { ok: false, response: fail(ErrorCodes.INVALID_ARGUMENT, 'patch.title must be a non-empty string') };
    }
    patch.title = patchRaw.title;
    touched += 1;
  }
  if (patchRaw.description !== undefined) {
    if (typeof patchRaw.description !== 'string') {
      return { ok: false, response: fail(ErrorCodes.INVALID_ARGUMENT, 'patch.description must be a string') };
    }
    patch.description = patchRaw.description;
    touched += 1;
  }
  if (patchRaw.obligationType !== undefined) {
    if (!isNonEmptyString(patchRaw.obligationType)) {
      return { ok: false, response: fail(ErrorCodes.INVALID_ARGUMENT, 'patch.obligationType must be a non-empty string') };
    }
    patch.obligationType = patchRaw.obligationType;
    touched += 1;
  }
  if (patchRaw.severity !== undefined) {
    if (typeof patchRaw.severity !== 'string' || !(SEVERITIES as readonly string[]).includes(patchRaw.severity)) {
      return { ok: false, response: fail(ErrorCodes.INVALID_ARGUMENT, 'patch.severity is invalid') };
    }
    patch.severity = patchRaw.severity as ReviseDraftRequest['patch']['severity'];
    touched += 1;
  }
  if (patchRaw.effectiveFrom !== undefined) {
    if (!isIsoDate(patchRaw.effectiveFrom)) {
      return { ok: false, response: fail(ErrorCodes.INVALID_ARGUMENT, 'patch.effectiveFrom must be a valid date string') };
    }
    patch.effectiveFrom = patchRaw.effectiveFrom;
    touched += 1;
  }
  if (patchRaw.effectiveTo !== undefined) {
    if (patchRaw.effectiveTo !== null && !isIsoDate(patchRaw.effectiveTo)) {
      return { ok: false, response: fail(ErrorCodes.INVALID_ARGUMENT, 'patch.effectiveTo must be null or a valid date string') };
    }
    patch.effectiveTo = patchRaw.effectiveTo as string | null;
    touched += 1;
  }

  if (touched === 0) {
    return { ok: false, response: fail(ErrorCodes.EMPTY_PATCH, 'patch must contain at least one field') };
  }

  return {
    ok: true,
    value: {
      draftId: raw.draftId,
      idempotencyKey: raw.idempotencyKey,
      expectedVersion: raw.expectedVersion,
      patch,
      operatorId: raw.operatorId,
    },
  };
}

export function createHandler(deps: HandlerDeps = {}) {
  const service = new ReviseDraftService({
    draftRepo: deps.draftRepo ?? new InMemoryDraftRepo(),
    idempotencyRepo: deps.idempotencyRepo ?? new InMemoryIdempotencyRepo(),
    now: deps.now,
    newReceiptId: deps.newReceiptId,
  });

  return function handler(req: unknown): ReviseDraftResponse {
    const validated = validateRequest(req);
    if (!validated.ok) return validated.response;
    try {
      return service.revise(validated.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail(ErrorCodes.INTERNAL_ERROR, message);
    }
  };
}

export const handler = createHandler();
