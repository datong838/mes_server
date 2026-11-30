import { randomUUID } from 'node:crypto';

/**
 * rule.equivalence.reviseDraft
 *
 * 修订（revise）一个已存在的等价规则草稿。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）
 * 全部合并在本文件内，但职责边界清晰。
 */

// ---------------------------------------------------------------------------
// 领域类型
// ---------------------------------------------------------------------------

export type RuleStatus = 'draft' | 'published' | 'archived';

export interface EquivalenceRuleDraft {
  id: string;
  name: string;
  description: string;
  /** 等价规则表达式（左式） */
  leftExpression: string;
  /** 等价规则表达式（右式） */
  rightExpression: string;
  status: RuleStatus;
  revision: number;
  updatedAt: string;
}

export interface ReviseDraftRequest {
  /** 目标草稿 id */
  draftId: string;
  /** 幂等键，重复提交返回同一回执 */
  idempotencyKey: string;
  /** 期望修订的基线版本，用于乐观锁 */
  expectedRevision: number;
  /** 可选字段：只更新传入的字段 */
  name?: string;
  description?: string;
  leftExpression?: string;
  rightExpression?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revised' | 'replayed';
  draft: EquivalenceRuleDraft;
}

// ---------------------------------------------------------------------------
// 错误模型
// ---------------------------------------------------------------------------

export type RuleErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IMMUTABLE_STATE'
  | 'INTERNAL';

export interface RuleError {
  code: RuleErrorCode;
  message: string;
  details?: Record<string, string>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: RuleError };

/** 泛型化类型守卫：入参类型必须泛型，避免收窄失败。 */
export function isRuleError<T>(v: T | RuleError): v is RuleError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

function fail(code: RuleErrorCode, message: string, details?: Record<string, string>): { ok: false; error: RuleError } {
  const error: RuleError = details ? { code, message, details } : { code, message };
  return { ok: false, error };
}

// ---------------------------------------------------------------------------
// repo 层（内存实现，可替换）
// ---------------------------------------------------------------------------

export interface RuleRepo {
  findDraftById(id: string): EquivalenceRuleDraft | undefined;
  saveDraft(draft: EquivalenceRuleDraft): void;
  findReceipt(idempotencyKey: string): ReviseDraftResponse | undefined;
  saveReceipt(idempotencyKey: string, response: ReviseDraftResponse): void;
}

export function createInMemoryRuleRepo(seed?: EquivalenceRuleDraft[]): RuleRepo {
  const drafts = new Map<string, EquivalenceRuleDraft>();
  const receipts = new Map<string, ReviseDraftResponse>();
  if (seed) {
    for (const d of seed) {
      drafts.set(d.id, { ...d });
    }
  }
  return {
    findDraftById(id: string): EquivalenceRuleDraft | undefined {
      const found = drafts.get(id);
      return found ? { ...found } : undefined;
    },
    saveDraft(draft: EquivalenceRuleDraft): void {
      drafts.set(draft.id, { ...draft });
    },
    findReceipt(idempotencyKey: string): ReviseDraftResponse | undefined {
      const found = receipts.get(idempotencyKey);
      return found ? { ...found, draft: { ...found.draft } } : undefined;
    },
    saveReceipt(idempotencyKey: string, response: ReviseDraftResponse): void {
      receipts.set(idempotencyKey, { ...response, draft: { ...response.draft } });
    },
  };
}

// ---------------------------------------------------------------------------
// 依赖注入
// ---------------------------------------------------------------------------

export interface ReviseDraftDeps {
  repo: RuleRepo;
  /** 生成新 id；默认 randomUUID（两边都是函数类型，保持一致） */
  newId?: () => string;
  /** 当前时间；默认 () => new Date().toISOString() */
  now?: () => string;
}

// ---------------------------------------------------------------------------
// 输入校验
// ---------------------------------------------------------------------------

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

interface ValidatedReviseInput {
  draftId: string;
  idempotencyKey: string;
  expectedRevision: number;
  patch: {
    name?: string;
    description?: string;
    leftExpression?: string;
    rightExpression?: string;
  };
}

function validateRequest(raw: unknown): HandlerResult<ValidatedReviseInput> {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }

  const draftId = raw['draftId'];
  if (!isNonEmptyString(draftId)) {
    return fail('INVALID_ARGUMENT', 'draftId is required and must be a non-empty string');
  }

  const idempotencyKey = raw['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required and must be a non-empty string');
  }

  const expectedRevision = raw['expectedRevision'];
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return fail('INVALID_ARGUMENT', 'expectedRevision must be a non-negative integer');
  }

  const patch: ValidatedReviseInput['patch'] = {};

  const name = raw['name'];
  if (name !== undefined) {
    if (!isNonEmptyString(name)) {
      return fail('INVALID_ARGUMENT', 'name must be a non-empty string when provided');
    }
    patch.name = name;
  }

  const description = raw['description'];
  if (description !== undefined) {
    if (typeof description !== 'string') {
      return fail('INVALID_ARGUMENT', 'description must be a string when provided');
    }
    patch.description = description;
  }

  const leftExpression = raw['leftExpression'];
  if (leftExpression !== undefined) {
    if (!isNonEmptyString(leftExpression)) {
      return fail('INVALID_ARGUMENT', 'leftExpression must be a non-empty string when provided');
    }
    patch.leftExpression = leftExpression;
  }

  const rightExpression = raw['rightExpression'];
  if (rightExpression !== undefined) {
    if (!isNonEmptyString(rightExpression)) {
      return fail('INVALID_ARGUMENT', 'rightExpression must be a non-empty string when provided');
    }
    patch.rightExpression = rightExpression;
  }

  if (
    patch.name === undefined &&
    patch.description === undefined &&
    patch.leftExpression === undefined &&
    patch.rightExpression === undefined
  ) {
    return fail('INVALID_ARGUMENT', 'at least one field to revise must be provided');
  }

  return {
    ok: true,
    value: { draftId, idempotencyKey, expectedRevision, patch },
  };
}

// ---------------------------------------------------------------------------
// service 层
// ---------------------------------------------------------------------------

function reviseDraftService(
  input: ValidatedReviseInput,
  deps: ReviseDraftDeps,
): HandlerResult<ReviseDraftResponse> {
  const { repo } = deps;
  const newId: () => string = deps.newId ?? randomUUID;
  const now: () => string = deps.now ?? (() => new Date().toISOString());

  // 幂等：同一 idempotencyKey 直接回放
  const existingReceipt = repo.findReceipt(input.idempotencyKey);
  if (existingReceipt) {
    return {
      ok: true,
      value: {
        receiptId: existingReceipt.receiptId,
        idempotencyKey: existingReceipt.idempotencyKey,
        resultKind: 'replayed',
        draft: { ...existingReceipt.draft },
      },
    };
  }

  const current = repo.findDraftById(input.draftId);
  if (!current) {
    return fail('NOT_FOUND', `draft not found: ${input.draftId}`, { draftId: input.draftId });
  }

  if (current.status !== 'draft') {
    return fail(
      'IMMUTABLE_STATE',
      `draft ${input.draftId} is in status ${current.status} and cannot be revised`,
      { draftId: input.draftId, status: current.status },
    );
  }

  if (current.revision !== input.expectedRevision) {
    return fail(
      'CONFLICT',
      `revision mismatch: expected ${input.expectedRevision}, actual ${current.revision}`,
      { expected: String(input.expectedRevision), actual: String(current.revision) },
    );
  }

  const next: EquivalenceRuleDraft = {
    ...current,
    name: input.patch.name ?? current.name,
    description: input.patch.description ?? current.description,
    leftExpression: input.patch.leftExpression ?? current.leftExpression,
    rightExpression: input.patch.rightExpression ?? current.rightExpression,
    revision: current.revision + 1,
    updatedAt: now(),
  };

  repo.saveDraft(next);

  const response: ReviseDraftResponse = {
    receiptId: newId(),
    idempotencyKey: input.idempotencyKey,
    resultKind: 'revised',
    draft: { ...next },
  };

  repo.saveReceipt(input.idempotencyKey, response);

  return { ok: true, value: response };
}

// ---------------------------------------------------------------------------
// handler 层
// ---------------------------------------------------------------------------

export type ReviseDraftHandler = (req: unknown) => HandlerResult<ReviseDraftResponse>;

export function createReviseDraftHandler(deps: ReviseDraftDeps): ReviseDraftHandler {
  return (req: unknown): HandlerResult<ReviseDraftResponse> => {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return validated;
    }
    try {
      return reviseDraftService(validated.value, deps);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL', message);
    }
  };
}

/** 默认 handler（内存 repo，便于本地/测试直接调用） */
export const handler: ReviseDraftHandler = createReviseDraftHandler({
  repo: createInMemoryRuleRepo(),
});

export default handler;
