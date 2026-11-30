import { randomUUID } from 'node:crypto';

/**
 * content.access.reviseDraft
 *
 * 修订一份已存在的草稿内容。上游依赖 content.access.createDraft 的回执
 * （receiptId / idempotencyKey / resultKind），本卡在其基础上实现修订语义。
 *
 * 分层：handler（入参校验 + 编排） / service（业务） / repo（数据访问）
 * 均在本文件内，但职责边界清晰，错误码显式。
 */

/* ------------------------------------------------------------------ */
/* 错误模型                                                            */
/* ------------------------------------------------------------------ */

export type ReviseDraftErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_MISMATCH'
  | 'INTERNAL_ERROR';

export interface ReviseDraftError {
  readonly kind: 'error';
  readonly code: ReviseDraftErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

/** 泛型化类型守卫：入参类型必须泛型，避免收窄失败。 */
export function isReviseDraftError<T>(v: T | ReviseDraftError): v is ReviseDraftError {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as { kind?: unknown }).kind === 'error' &&
    typeof (v as { code?: unknown }).code === 'string'
  );
}

function fail(
  code: ReviseDraftErrorCode,
  message: string,
  details?: Record<string, unknown>,
): ReviseDraftError {
  const err: ReviseDraftError = { kind: 'error', code, message };
  if (details !== undefined) {
    return { ...err, details };
  }
  return err;
}

/* ------------------------------------------------------------------ */
/* 契约类型                                                            */
/* ------------------------------------------------------------------ */

export interface ReviseDraftRequest {
  /** 目标草稿 id（createDraft 回执中的 receiptId 对应的草稿） */
  readonly draftId: string;
  /** 幂等键，重复提交同一 key 必须返回同一结果 */
  readonly idempotencyKey: string;
  /** 客户端期望的当前版本号，用于乐观并发控制 */
  readonly expectedVersion: number;
  /** 修订后的正文内容 */
  readonly content: string;
  /** 可选标题修订 */
  readonly title?: string;
  /** 操作者 id */
  readonly actorId: string;
}

export interface ReviseDraftResult {
  readonly kind: 'ok';
  readonly draftId: string;
  readonly version: number;
  readonly idempotencyKey: string;
  readonly revisedAt: string;
  readonly resultKind: 'revised';
}

export type ReviseDraftResponse = ReviseDraftResult | ReviseDraftError;

/* ------------------------------------------------------------------ */
/* 领域模型与 repo                                                     */
/* ------------------------------------------------------------------ */

export interface DraftRecord {
  readonly draftId: string;
  readonly title: string;
  readonly content: string;
  readonly version: number;
  readonly updatedAt: string;
}

export interface IdempotencyRecord {
  readonly idempotencyKey: string;
  readonly draftId: string;
  readonly response: ReviseDraftResult;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | null>;
  save(record: DraftRecord): Promise<void>;
  findIdempotency(key: string): Promise<IdempotencyRecord | null>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export function createInMemoryDraftRepo(seed?: readonly DraftRecord[]): DraftRepo {
  const drafts = new Map<string, DraftRecord>();
  const idem = new Map<string, IdempotencyRecord>();
  if (seed !== undefined) {
    for (const d of seed) {
      drafts.set(d.draftId, d);
    }
  }
  return {
    async findById(draftId: string): Promise<DraftRecord | null> {
      return drafts.get(draftId) ?? null;
    },
    async save(record: DraftRecord): Promise<void> {
      drafts.set(record.draftId, record);
    },
    async findIdempotency(key: string): Promise<IdempotencyRecord | null> {
      return idem.get(key) ?? null;
    },
    async saveIdempotency(record: IdempotencyRecord): Promise<void> {
      idem.set(record.idempotencyKey, record);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 依赖注入                                                            */
/* ------------------------------------------------------------------ */

export interface ReviseDraftDeps {
  readonly repo: DraftRepo;
  /** 时钟，默认 Date.now；两边都是函数，保持类型一致 */
  readonly now?: () => number;
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(req: unknown): ReviseDraftRequest | ReviseDraftError {
  if (req === null || typeof req !== 'object') {
    return fail('INVALID_ARGUMENT', 'request must be an object');
  }
  const r = req as Record<string, unknown>;
  if (!isNonEmptyString(r['draftId'])) {
    return fail('INVALID_ARGUMENT', 'draftId must be a non-empty string');
  }
  if (!isNonEmptyString(r['idempotencyKey'])) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string');
  }
  if (typeof r['expectedVersion'] !== 'number' || !Number.isInteger(r['expectedVersion']) || r['expectedVersion'] < 0) {
    return fail('INVALID_ARGUMENT', 'expectedVersion must be a non-negative integer');
  }
  if (typeof r['content'] !== 'string') {
    return fail('INVALID_ARGUMENT', 'content must be a string');
  }
  if (r['title'] !== undefined && typeof r['title'] !== 'string') {
    return fail('INVALID_ARGUMENT', 'title must be a string when provided');
  }
  if (!isNonEmptyString(r['actorId'])) {
    return fail('INVALID_ARGUMENT', 'actorId must be a non-empty string');
  }

  const title = r['title'];
  const base: ReviseDraftRequest = {
    draftId: r['draftId'],
    idempotencyKey: r['idempotencyKey'],
    expectedVersion: r['expectedVersion'],
    content: r['content'],
    actorId: r['actorId'],
  };
  if (typeof title === 'string') {
    return { ...base, title };
  }
  return base;
}

/* ------------------------------------------------------------------ */
/* service                                                             */
/* ------------------------------------------------------------------ */

export async function reviseDraftService(
  req: ReviseDraftRequest,
  deps: ReviseDraftDeps,
): Promise<ReviseDraftResponse> {
  const now = deps.now ?? Date.now;

  // 幂等：同一 key 已处理过则直接回放
  const existing = await deps.repo.findIdempotency(req.idempotencyKey);
  if (existing !== null) {
    if (existing.draftId !== req.draftId) {
      return fail('IDEMPOTENCY_MISMATCH', 'idempotencyKey reused for a different draft', {
        idempotencyKey: req.idempotencyKey,
        draftId: existing.draftId,
      });
    }
    return existing.response;
  }

  const draft = await deps.repo.findById(req.draftId);
  if (draft === null) {
    return fail('DRAFT_NOT_FOUND', 'draft not found', { draftId: req.draftId });
  }

  if (draft.version !== req.expectedVersion) {
    return fail('VERSION_CONFLICT', 'expectedVersion does not match current draft version', {
      draftId: req.draftId,
      expectedVersion: req.expectedVersion,
      currentVersion: draft.version,
    });
  }

  const revisedAt = new Date(now()).toISOString();
  const nextVersion = draft.version + 1;
  const nextTitle = req.title !== undefined ? req.title : draft.title;

  const updated: DraftRecord = {
    draftId: draft.draftId,
    title: nextTitle,
    content: req.content,
    version: nextVersion,
    updatedAt: revisedAt,
  };
  await deps.repo.save(updated);

  const result: ReviseDraftResult = {
    kind: 'ok',
    draftId: updated.draftId,
    version: updated.version,
    idempotencyKey: req.idempotencyKey,
    revisedAt,
    resultKind: 'revised',
  };
  await deps.repo.saveIdempotency({
    idempotencyKey: req.idempotencyKey,
    draftId: updated.draftId,
    response: result,
  });
  return result;
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

export type ReviseDraftHandler = (req: unknown) => Promise<ReviseDraftResponse>;

export function createReviseDraftHandler(deps: ReviseDraftDeps): ReviseDraftHandler {
  return async function handler(req: unknown): Promise<ReviseDraftResponse> {
    const validated = validateRequest(req);
    if (isReviseDraftError(validated)) {
      return validated;
    }
    try {
      return await reviseDraftService(validated, deps);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

/** 默认 handler：使用进程内内存 repo，便于独立运行与测试。 */
export const handler: ReviseDraftHandler = createReviseDraftHandler({
  repo: createInMemoryDraftRepo(),
});

/** 供测试/装配使用：生成一个新的幂等键。 */
export function newIdempotencyKey(): string {
  return randomUUID();
}
