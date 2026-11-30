import { randomUUID } from 'node:crypto';

/**
 * rule.cutting.reviseDraft
 *
 * 修订（revise）一张已存在的切割规则草稿。
 * 上游依赖 T-rule.cutting.createDraft 的产出约定：
 *   handler(req) -> resp，回执含 receiptId / idempotencyKey / resultKind。
 *
 * 本卡无冻结契约文件，字段按接口约定实现，并保持与 createDraft 回执形状一致。
 */

export type ResultKind = 'created' | 'revised' | 'replayed';

export interface ReviseDraftRequest {
  /** 目标草稿 id（必填） */
  draftId: string;
  /** 幂等键（必填，重复提交返回同一回执） */
  idempotencyKey: string;
  /** 修订后的规则内容（必填，非空对象） */
  patch: Record<string, unknown>;
  /** 期望的草稿版本号（可选，用于乐观并发） */
  expectedVersion?: number;
  /** 操作人（可选） */
  operator?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  revisedAt: string;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; data: ReviseDraftResponse }
  | { ok: false; error: HandlerError };

/** 草稿存储记录 */
export interface DraftRecord {
  draftId: string;
  version: number;
  content: Record<string, unknown>;
  updatedAt: string;
}

/** 幂等回执存储记录 */
export interface ReceiptRecord {
  idempotencyKey: string;
  draftId: string;
  response: ReviseDraftResponse;
}

/** 数据访问层（repo） */
export interface ReviseDraftRepo {
  getDraft(draftId: string): Promise<DraftRecord | null>;
  saveDraft(record: DraftRecord): Promise<void>;
  getReceipt(idempotencyKey: string): Promise<ReceiptRecord | null>;
  saveReceipt(record: ReceiptRecord): Promise<void>;
}

/** 依赖注入（便于测试） */
export interface ReviseDraftDeps {
  repo: ReviseDraftRepo;
  newId?: () => string;
  now?: () => Date;
}

/** 类型守卫：入参泛型化，避免收窄失败 */
export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult {
  const error: HandlerError = { code: 'INVALID_ARGUMENT', message };
  if (details !== undefined) {
    error.details = details;
  }
  return { ok: false, error };
}

/** 入参校验：返回规范化后的请求或错误 */
export function validateRequest(
  req: unknown,
): { ok: true; value: ReviseDraftRequest } | { ok: false; error: HandlerError } {
  if (!isPlainObject(req)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request must be an object' } };
  }
  const draftId = req['draftId'];
  if (!isNonEmptyString(draftId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' } };
  }
  const idempotencyKey = req['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' },
    };
  }
  const patch = req['patch'];
  if (!isPlainObject(patch)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must be an object' } };
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must not be empty' } };
  }
  const expectedVersionRaw = req['expectedVersion'];
  let expectedVersion: number | undefined;
  if (expectedVersionRaw !== undefined) {
    if (
      typeof expectedVersionRaw !== 'number' ||
      !Number.isInteger(expectedVersionRaw) ||
      expectedVersionRaw < 1
    ) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' },
      };
    }
    expectedVersion = expectedVersionRaw;
  }
  const operatorRaw = req['operator'];
  let operator: string | undefined;
  if (operatorRaw !== undefined) {
    if (!isNonEmptyString(operatorRaw)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operator must be a non-empty string' } };
    }
    operator = operatorRaw;
  }

  const value: ReviseDraftRequest = {
    draftId,
    idempotencyKey,
    patch,
  };
  if (expectedVersion !== undefined) {
    value.expectedVersion = expectedVersion;
  }
  if (operator !== undefined) {
    value.operator = operator;
  }
  return { ok: true, value };
}

/** 业务层：修订草稿 */
export async function reviseDraft(
  req: ReviseDraftRequest,
  deps: ReviseDraftDeps,
): Promise<HandlerResult> {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  // 幂等：先查回执
  const existingReceipt = await deps.repo.getReceipt(req.idempotencyKey);
  if (existingReceipt !== null) {
    if (existingReceipt.draftId !== req.draftId) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'idempotencyKey already used for another draft',
          details: { draftId: existingReceipt.draftId },
        },
      };
    }
    const replayed: ReviseDraftResponse = {
      ...existingReceipt.response,
      resultKind: 'replayed',
    };
    return { ok: true, data: replayed };
  }

  const draft = await deps.repo.getDraft(req.draftId);
  if (draft === null) {
    return {
      ok: false,
      error: { code: 'DRAFT_NOT_FOUND', message: `draft not found: ${req.draftId}` },
    };
  }

  if (req.expectedVersion !== undefined && req.expectedVersion !== draft.version) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: 'draft version conflict',
        details: { expected: req.expectedVersion, actual: draft.version },
      },
    };
  }

  const revisedAt = now().toISOString();
  const nextVersion = draft.version + 1;
  const nextContent: Record<string, unknown> = { ...draft.content, ...req.patch };

  await deps.repo.saveDraft({
    draftId: draft.draftId,
    version: nextVersion,
    content: nextContent,
    updatedAt: revisedAt,
  });

  const response: ReviseDraftResponse = {
    receiptId: newId(),
    idempotencyKey: req.idempotencyKey,
    resultKind: 'revised',
    draftId: draft.draftId,
    version: nextVersion,
    revisedAt,
  };

  await deps.repo.saveReceipt({
    idempotencyKey: req.idempotencyKey,
    draftId: draft.draftId,
    response,
  });

  return { ok: true, data: response };
}

/** handler：入参校验 + 编排 */
export function createReviseDraftHandler(deps: ReviseDraftDeps) {
  return async function handler(req: unknown): Promise<HandlerResult> {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    try {
      return await reviseDraft(validated.value, deps);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

/** 内存 repo，供默认导出与测试使用 */
export function createInMemoryRepo(): ReviseDraftRepo {
  const drafts = new Map<string, DraftRecord>();
  const receipts = new Map<string, ReceiptRecord>();
  return {
    async getDraft(draftId: string): Promise<DraftRecord | null> {
      const found = drafts.get(draftId);
      return found === undefined ? null : { ...found, content: { ...found.content } };
    },
    async saveDraft(record: DraftRecord): Promise<void> {
      drafts.set(record.draftId, { ...record, content: { ...record.content } });
    },
    async getReceipt(idempotencyKey: string): Promise<ReceiptRecord | null> {
      const found = receipts.get(idempotencyKey);
      return found === undefined ? null : { ...found, response: { ...found.response } };
    },
    async saveReceipt(record: ReceiptRecord): Promise<void> {
      receipts.set(record.idempotencyKey, { ...record, response: { ...record.response } });
    },
  };
}

/** 默认 handler（内存 repo），便于直接挂载 */
export const handler = createReviseDraftHandler({ repo: createInMemoryRepo() });
