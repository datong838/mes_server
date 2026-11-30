import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  baseRevision: number;
  patch: Record<string, unknown>;
  idempotencyKey: string;
  operator?: string;
}

export interface ReviseDraftResponse {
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
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult =
  | { ok: true; data: ReviseDraftResponse }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  revision: number;
  content: Record<string, unknown>;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | undefined>;
  save(record: DraftRecord): Promise<void>;
}

export interface ReceiptRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined>;
  save(record: ReceiptRecord): Promise<void>;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  now?: () => Date;
  newId?: () => string;
}

const MAX_PATCH_KEYS = 200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: ErrorCode, message: string): HandlerResult {
  return { ok: false, error: { code, message } };
}

function fingerprint(req: ReviseDraftRequest): string {
  // 【2026-11-29 02:1x A1′ 行为验证抓出的实现缺陷】原实现用
  // JSON.stringify(obj, ["draftId","baseRevision","patch","operator"]) ——
  // replacer 数组是**全层级白名单**：嵌套对象 patch 的字段（title…）会被过滤掉，
  // 任何 patch 都序列化成 {} → 不同 payload 算出同一指纹 → 幂等冲突永不触发
  // （测试：同 key 换 patch 期望 IDEMPOTENCY_CONFLICT，实际被当重放放行）。
  // 修正：对 patch 做键排序后整体序列化，不再用 replacer 白名单。
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable);
    if (v !== null && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      return Object.keys(o).sort().reduce<Record<string, unknown>>((acc, k) => {
        acc[k] = stable(o[k]);
        return acc;
      }, {});
    }
    return v;
  };
  return JSON.stringify([req.draftId, req.baseRevision, stable(req.patch), req.operator ?? null]);
}

function validate(input: unknown): { ok: true; value: ReviseDraftRequest } | { ok: false; error: HandlerError } {
  if (!isPlainObject(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const draftId = input['draftId'];
  if (!isNonEmptyString(draftId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' } };
  }
  const baseRevision = input['baseRevision'];
  if (typeof baseRevision !== 'number' || !Number.isInteger(baseRevision) || baseRevision < 1) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'baseRevision must be a positive integer' } };
  }
  const patch = input['patch'];
  if (!isPlainObject(patch)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must be an object' } };
  }
  const patchKeys = Object.keys(patch);
  if (patchKeys.length === 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must not be empty' } };
  }
  if (patchKeys.length > MAX_PATCH_KEYS) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `patch exceeds ${MAX_PATCH_KEYS} keys` } };
  }
  const idempotencyKey = input['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  const operator = input['operator'];
  if (operator !== undefined && typeof operator !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operator must be a string' } };
  }
  return {
    ok: true,
    value: {
      draftId,
      baseRevision,
      patch,
      idempotencyKey,
      ...(operator !== undefined ? { operator } : {}),
    },
  };
}

function applyPatch(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): { content: Record<string, unknown>; changed: boolean } {
  const content: Record<string, unknown> = { ...base };
  let changed = false;
  for (const key of Object.keys(patch)) {
    const next = patch[key];
    if (JSON.stringify(content[key]) !== JSON.stringify(next)) {
      content[key] = next;
      changed = true;
    }
  }
  return { content, changed };
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? (() => randomUUID());

  return async function handler(rawInput: unknown): Promise<HandlerResult> {
    const validated = validate(rawInput);
    if (!validated.ok) {
      return fail(validated.error.code, validated.error.message);
    }
    const req = validated.value;
    const requestFingerprint = fingerprint(req);

    const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(req.idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.requestFingerprint !== requestFingerprint) {
        return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey reused with different payload');
      }
      return { ok: true, data: existingReceipt.response };
    }

    const draft = await deps.draftRepo.findById(req.draftId);
    if (!draft) {
      return fail('DRAFT_NOT_FOUND', `draft ${req.draftId} not found`);
    }
    if (draft.revision !== req.baseRevision) {
      return fail(
        'REVISION_CONFLICT',
        `baseRevision ${req.baseRevision} does not match current revision ${draft.revision}`,
      );
    }

    const { content, changed } = applyPatch(draft.content, req.patch);
    const nextRevision = changed ? draft.revision + 1 : draft.revision;
    if (changed) {
      await deps.draftRepo.save({ draftId: draft.draftId, revision: nextRevision, content });
    }

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: req.idempotencyKey,
      resultKind: changed ? 'revised' : 'unchanged',
      draftId: draft.draftId,
      revision: nextRevision,
    };

    await deps.receiptRepo.save({
      idempotencyKey: req.idempotencyKey,
      requestFingerprint,
      response,
    });

    return { ok: true, data: response };
  };
}

export interface InMemoryStore {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
}

export function createInMemoryStore(seed: DraftRecord[] = []): InMemoryStore {
  const drafts = new Map<string, DraftRecord>();
  for (const d of seed) {
    drafts.set(d.draftId, { ...d, content: { ...d.content } });
  }
  const receipts = new Map<string, ReceiptRecord>();
  return {
    draftRepo: {
      async findById(draftId: string): Promise<DraftRecord | undefined> {
        const found = drafts.get(draftId);
        return found ? { ...found, content: { ...found.content } } : undefined;
      },
      async save(record: DraftRecord): Promise<void> {
        drafts.set(record.draftId, { ...record, content: { ...record.content } });
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined> {
        return receipts.get(key);
      },
      async save(record: ReceiptRecord): Promise<void> {
        receipts.set(record.idempotencyKey, record);
      },
    },
  };
}
