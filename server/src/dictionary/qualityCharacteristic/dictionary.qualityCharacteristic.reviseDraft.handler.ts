import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  /** 目标草稿标识 */
  draftId: string;
  /** 幂等键，客户端生成，重复提交返回同一回执 */
  idempotencyKey: string;
  /** 期望的草稿版本号，用于乐观并发控制 */
  expectedVersion: number;
  /** 修订后的字段集合（部分更新） */
  patch: QualityCharacteristicPatch;
  /** 操作人 */
  operatorId: string;
}

export interface QualityCharacteristicPatch {
  code?: string;
  name?: string;
  description?: string;
  category?: string;
  enabled?: boolean;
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
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; data: ReviseDraftResponse }
  | { ok: false; error: HandlerError };

export interface QualityCharacteristicDraft {
  draftId: string;
  version: number;
  code: string;
  name: string;
  description: string;
  category: string;
  enabled: boolean;
  updatedAt: string;
}

export interface DraftRepo {
  findById(draftId: string): Promise<QualityCharacteristicDraft | null>;
  save(draft: QualityCharacteristicDraft): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<ReviseDraftResponse | null>;
  save(idempotencyKey: string, response: ReviseDraftResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  idGenerator: () => string;
}

const CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{1,63}$/;
const MAX_NAME_LENGTH = 128;
const MAX_DESCRIPTION_LENGTH = 2048;
const MAX_CATEGORY_LENGTH = 64;
const MAX_ID_LENGTH = 128;

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function validatePatch(patch: unknown): HandlerError | null {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    return { code: 'INVALID_ARGUMENT', message: 'patch 必须是对象' };
  }
  const p = patch as Record<string, unknown>;
  const keys = Object.keys(p);
  if (keys.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'patch 至少包含一个字段' };
  }
  const allowed = new Set(['code', 'name', 'description', 'category', 'enabled']);
  for (const key of keys) {
    if (!allowed.has(key)) {
      return { code: 'INVALID_ARGUMENT', message: `patch 含未知字段: ${key}` };
    }
  }
  if (p.code !== undefined && !(typeof p.code === 'string' && CODE_PATTERN.test(p.code))) {
    return { code: 'INVALID_ARGUMENT', message: 'code 格式非法，需匹配 ^[A-Za-z][A-Za-z0-9_-]{1,63}$' };
  }
  if (p.name !== undefined && !isNonEmptyString(p.name, MAX_NAME_LENGTH)) {
    return { code: 'INVALID_ARGUMENT', message: `name 必须为非空字符串且长度 <= ${MAX_NAME_LENGTH}` };
  }
  if (p.description !== undefined && !(typeof p.description === 'string' && p.description.length <= MAX_DESCRIPTION_LENGTH)) {
    return { code: 'INVALID_ARGUMENT', message: `description 必须为字符串且长度 <= ${MAX_DESCRIPTION_LENGTH}` };
  }
  if (p.category !== undefined && !isNonEmptyString(p.category, MAX_CATEGORY_LENGTH)) {
    return { code: 'INVALID_ARGUMENT', message: `category 必须为非空字符串且长度 <= ${MAX_CATEGORY_LENGTH}` };
  }
  if (p.enabled !== undefined && typeof p.enabled !== 'boolean') {
    return { code: 'INVALID_ARGUMENT', message: 'enabled 必须为布尔值' };
  }
  return null;
}

function validateRequest(req: unknown): HandlerError | null {
  if (typeof req !== 'object' || req === null || Array.isArray(req)) {
    return { code: 'INVALID_ARGUMENT', message: '请求体必须是对象' };
  }
  const r = req as Record<string, unknown>;
  if (!isNonEmptyString(r.draftId, MAX_ID_LENGTH)) {
    return { code: 'INVALID_ARGUMENT', message: 'draftId 必须为非空字符串' };
  }
  if (!isNonEmptyString(r.idempotencyKey, MAX_ID_LENGTH)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey 必须为非空字符串' };
  }
  if (!isNonEmptyString(r.operatorId, MAX_ID_LENGTH)) {
    return { code: 'INVALID_ARGUMENT', message: 'operatorId 必须为非空字符串' };
  }
  if (typeof r.expectedVersion !== 'number' || !Number.isInteger(r.expectedVersion) || r.expectedVersion < 1) {
    return { code: 'INVALID_ARGUMENT', message: 'expectedVersion 必须为 >= 1 的整数' };
  }
  return validatePatch(r.patch);
}

function applyPatch(draft: QualityCharacteristicDraft, patch: QualityCharacteristicPatch): QualityCharacteristicDraft {
  return {
    ...draft,
    code: patch.code ?? draft.code,
    name: patch.name ?? draft.name,
    description: patch.description ?? draft.description,
    category: patch.category ?? draft.category,
    enabled: patch.enabled ?? draft.enabled,
  };
}

function isSameContent(a: QualityCharacteristicDraft, b: QualityCharacteristicDraft): boolean {
  return (
    a.code === b.code &&
    a.name === b.name &&
    a.description === b.description &&
    a.category === b.category &&
    a.enabled === b.enabled
  );
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return async function handler(req: unknown): Promise<HandlerResult> {
    const validationError = validateRequest(req);
    if (validationError) {
      return { ok: false, error: validationError };
    }
    const input = req as ReviseDraftRequest;

    try {
      const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(input.idempotencyKey);
      if (existingReceipt) {
        if (existingReceipt.draftId !== input.draftId) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: '同一 idempotencyKey 已用于其他草稿',
              details: { draftId: existingReceipt.draftId },
            },
          };
        }
        return { ok: true, data: existingReceipt };
      }

      const draft = await deps.draftRepo.findById(input.draftId);
      if (!draft) {
        return {
          ok: false,
          error: { code: 'DRAFT_NOT_FOUND', message: '草稿不存在', details: { draftId: input.draftId } },
        };
      }

      if (draft.version !== input.expectedVersion) {
        return {
          ok: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: '草稿版本已变更，请刷新后重试',
            details: { expectedVersion: input.expectedVersion, actualVersion: draft.version },
          },
        };
      }

      const revisedAt = deps.clock.now().toISOString();
      const patched = applyPatch(draft, input.patch);
      const unchanged = isSameContent(draft, patched);

      let nextDraft: QualityCharacteristicDraft;
      if (unchanged) {
        nextDraft = { ...draft, updatedAt: revisedAt };
      } else {
        nextDraft = { ...patched, version: draft.version + 1, updatedAt: revisedAt };
      }
      await deps.draftRepo.save(nextDraft);

      const response: ReviseDraftResponse = {
        receiptId: deps.idGenerator(),
        idempotencyKey: input.idempotencyKey,
        resultKind: unchanged ? 'unchanged' : 'revised',
        draftId: nextDraft.draftId,
        version: nextDraft.version,
        revisedAt,
      };
      await deps.receiptRepo.save(input.idempotencyKey, response);
      return { ok: true, data: response };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : '未知错误',
        },
      };
    }
  };
}

export interface InMemoryStore {
  drafts: Map<string, QualityCharacteristicDraft>;
  receipts: Map<string, ReviseDraftResponse>;
}

export function createInMemoryDeps(store?: Partial<InMemoryStore>): HandlerDeps {
  const drafts = store?.drafts ?? new Map<string, QualityCharacteristicDraft>();
  const receipts = store?.receipts ?? new Map<string, ReviseDraftResponse>();
  return {
    draftRepo: {
      async findById(draftId: string) {
        return drafts.get(draftId) ?? null;
      },
      async save(draft: QualityCharacteristicDraft) {
        drafts.set(draft.draftId, draft);
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(idempotencyKey: string) {
        return receipts.get(idempotencyKey) ?? null;
      },
      async save(idempotencyKey: string, response: ReviseDraftResponse) {
        receipts.set(idempotencyKey, response);
      },
    },
    clock: { now: () => new Date() },
    idGenerator: () => randomUUID(),
  };
}

export const handler = createReviseDraftHandler(createInMemoryDeps());
