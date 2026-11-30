import { randomUUID } from 'node:crypto';

export type ResultKind = 'materialized' | 'replayed';

export interface MaterializeNativeDraftRequest {
  /** 上游 createDraft 回执中的草稿 id */
  draftId: string;
  /** 幂等键，重复提交同一 key 返回同一结果 */
  idempotencyKey: string;
  /** 目标原生草稿类型，例如 'qualityExemptionScope' */
  nativeType: string;
  /** 可选：草稿内容快照，用于物化 */
  payload?: Record<string, unknown>;
}

export interface MaterializeNativeDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  nativeType: string;
  materializedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: MaterializeNativeDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

interface DraftRecord {
  draftId: string;
  nativeType: string;
  payload: Record<string, unknown>;
}

interface IdempotencyRecord {
  requestFingerprint: string;
  response: MaterializeNativeDraftResponse;
}

/** repo 层：内存实现，便于测试注入 */
export interface MaterializeRepo {
  getDraft(draftId: string): DraftRecord | undefined;
  getIdempotency(key: string): IdempotencyRecord | undefined;
  saveIdempotency(key: string, record: IdempotencyRecord): void;
}

export function createInMemoryRepo(seedDrafts: DraftRecord[] = []): MaterializeRepo {
  const drafts = new Map<string, DraftRecord>();
  for (const d of seedDrafts) {
    drafts.set(d.draftId, d);
  }
  const idempotency = new Map<string, IdempotencyRecord>();
  return {
    getDraft(draftId: string): DraftRecord | undefined {
      return drafts.get(draftId);
    },
    getIdempotency(key: string): IdempotencyRecord | undefined {
      return idempotency.get(key);
    },
    saveIdempotency(key: string, record: IdempotencyRecord): void {
      idempotency.set(key, record);
    },
  };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function fingerprint(req: MaterializeNativeDraftRequest): string {
  return JSON.stringify({
    draftId: req.draftId,
    nativeType: req.nativeType,
    payload: req.payload ?? null,
  });
}

function validate(req: unknown): { ok: true; value: MaterializeNativeDraftRequest } | HandlerError {
  if (typeof req !== 'object' || req === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const r = req as Record<string, unknown>;
  if (!isNonEmptyString(r['draftId'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(r['idempotencyKey'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!isNonEmptyString(r['nativeType'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'nativeType is required' };
  }
  if (r['payload'] !== undefined && (typeof r['payload'] !== 'object' || r['payload'] === null || Array.isArray(r['payload']))) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'payload must be an object when provided' };
  }
  return {
    ok: true,
    value: {
      draftId: r['draftId'],
      idempotencyKey: r['idempotencyKey'],
      nativeType: r['nativeType'],
      payload: r['payload'] as Record<string, unknown> | undefined,
    },
  };
}

/** service 层：物化原生草稿 */
export function materializeNativeDraft(
  repo: MaterializeRepo,
  req: MaterializeNativeDraftRequest,
  now: () => Date = () => new Date(),
): HandlerResult {
  const fp = fingerprint(req);
  const existing = repo.getIdempotency(req.idempotencyKey);
  if (existing) {
    if (existing.requestFingerprint !== fp) {
      return {
        ok: false,
        code: 'IDEMPOTENCY_CONFLICT',
        message: 'idempotencyKey reused with different request payload',
      };
    }
    return {
      ok: true,
      data: { ...existing.response, resultKind: 'replayed' },
    };
  }

  const draft = repo.getDraft(req.draftId);
  if (!draft) {
    return { ok: false, code: 'DRAFT_NOT_FOUND', message: `draft ${req.draftId} not found` };
  }

  const response: MaterializeNativeDraftResponse = {
    receiptId: randomUUID(),
    idempotencyKey: req.idempotencyKey,
    resultKind: 'materialized',
    draftId: draft.draftId,
    nativeType: req.nativeType,
    materializedAt: now().toISOString(),
  };

  repo.saveIdempotency(req.idempotencyKey, { requestFingerprint: fp, response });
  return { ok: true, data: response };
}

/** handler 层：入参校验 + 编排 */
export function handler(
  req: unknown,
  repo: MaterializeRepo = createInMemoryRepo(),
  now: () => Date = () => new Date(),
): HandlerResult {
  const validated = validate(req);
  if ('ok' in validated && validated.ok === false) {
    return validated;
  }
  if (!('ok' in validated) || validated.ok !== true) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'invalid request' };
  }
  return materializeNativeDraft(repo, validated.value, now);
}

export default handler;
