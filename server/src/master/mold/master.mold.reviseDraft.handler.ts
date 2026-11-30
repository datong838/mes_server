import { createHash } from 'node:crypto';

/**
 * master.mold.reviseDraft
 *
 * 修订模具草稿：在已有草稿（由 master.mold.createDraft 产出）基础上提交修订内容。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（内存数据访问）。
 * 错误码统一为字符串常量，便于契约测试断言。
 */

export type ResultKind = 'revised' | 'replayed';

export interface ReviseDraftRequest {
  /** 目标草稿 id */
  draftId: string;
  /** 幂等键，同一 key 重复提交返回首次结果 */
  idempotencyKey: string;
  /** 修订后的模具名称 */
  name?: string;
  /** 修订后的模具规格描述 */
  spec?: string;
  /** 修订后的版本号（正整数） */
  revision?: number;
  /** 操作人 */
  operator: string;
}

export interface ReviseDraftResponse {
  ok: boolean;
  code: string;
  message: string;
  receiptId?: string;
  idempotencyKey?: string;
  resultKind?: ResultKind;
  draft?: MoldDraft;
}

export interface MoldDraft {
  draftId: string;
  name: string;
  spec: string;
  revision: number;
  status: 'draft';
  updatedBy: string;
  updatedAt: string;
}

export const ERROR_CODES = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  DRAFT_NOT_FOUND: 'DRAFT_NOT_FOUND',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/* ------------------------------------------------------------------ */
/* repo 层：内存数据访问（可替换为真实 DB）                              */
/* ------------------------------------------------------------------ */

export interface DraftRepo {
  findById(draftId: string): MoldDraft | undefined;
  save(draft: MoldDraft): void;
}

export interface IdempotencyRepo {
  get(key: string): ReviseDraftResponse | undefined;
  put(key: string, response: ReviseDraftResponse): void;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly store = new Map<string, MoldDraft>();

  constructor(seed: readonly MoldDraft[] = []) {
    for (const draft of seed) {
      this.store.set(draft.draftId, { ...draft });
    }
  }

  findById(draftId: string): MoldDraft | undefined {
    const found = this.store.get(draftId);
    return found ? { ...found } : undefined;
  }

  save(draft: MoldDraft): void {
    this.store.set(draft.draftId, { ...draft });
  }
}

export class InMemoryIdempotencyRepo implements IdempotencyRepo {
  private readonly store = new Map<string, ReviseDraftResponse>();

  get(key: string): ReviseDraftResponse | undefined {
    const found = this.store.get(key);
    return found ? cloneResponse(found) : undefined;
  }

  put(key: string, response: ReviseDraftResponse): void {
    this.store.set(key, cloneResponse(response));
  }
}

function cloneResponse(resp: ReviseDraftResponse): ReviseDraftResponse {
  return { ...resp, draft: resp.draft ? { ...resp.draft } : undefined };
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                             */
/* ------------------------------------------------------------------ */

interface ValidationOk {
  ok: true;
  value: Required<Pick<ReviseDraftRequest, 'draftId' | 'idempotencyKey' | 'operator'>> &
    Pick<ReviseDraftRequest, 'name' | 'spec' | 'revision'>;
}

interface ValidationFail {
  ok: false;
  code: ErrorCode;
  message: string;
}

type ValidationResult = ValidationOk | ValidationFail;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateRequest(raw: unknown): ValidationResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, code: ERROR_CODES.INVALID_ARGUMENT, message: 'request must be an object' };
  }
  const req = raw as Record<string, unknown>;

  if (!isNonEmptyString(req['draftId'])) {
    return { ok: false, code: ERROR_CODES.INVALID_ARGUMENT, message: 'draftId is required' };
  }
  if (!isNonEmptyString(req['idempotencyKey'])) {
    return { ok: false, code: ERROR_CODES.INVALID_ARGUMENT, message: 'idempotencyKey is required' };
  }
  if (!isNonEmptyString(req['operator'])) {
    return { ok: false, code: ERROR_CODES.INVALID_ARGUMENT, message: 'operator is required' };
  }

  const name = req['name'];
  if (name !== undefined && !isNonEmptyString(name)) {
    return { ok: false, code: ERROR_CODES.INVALID_ARGUMENT, message: 'name must be a non-empty string' };
  }

  const spec = req['spec'];
  if (spec !== undefined && typeof spec !== 'string') {
    return { ok: false, code: ERROR_CODES.INVALID_ARGUMENT, message: 'spec must be a string' };
  }

  const revision = req['revision'];
  if (revision !== undefined) {
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) {
      return { ok: false, code: ERROR_CODES.INVALID_ARGUMENT, message: 'revision must be a positive integer' };
    }
  }

  if (name === undefined && spec === undefined && revision === undefined) {
    return { ok: false, code: ERROR_CODES.INVALID_ARGUMENT, message: 'at least one of name/spec/revision is required' };
  }

  return {
    ok: true,
    value: {
      draftId: req['draftId'] as string,
      idempotencyKey: req['idempotencyKey'] as string,
      operator: req['operator'] as string,
      name: name as string | undefined,
      spec: spec as string | undefined,
      revision: revision as number | undefined,
    },
  };
}

/* ------------------------------------------------------------------ */
/* service 层：业务规则                                                 */
/* ------------------------------------------------------------------ */

export interface ReviseDraftDeps {
  draftRepo: DraftRepo;
  idempotencyRepo: IdempotencyRepo;
  now?: () => Date;
  newReceiptId?: () => string;
}

function defaultReceiptId(draftId: string, idempotencyKey: string, revision: number): string {
  const digest = createHash('sha256')
    .update(`${draftId}|${idempotencyKey}|${revision}`)
    .digest('hex')
    .slice(0, 16);
  return `rcpt_${digest}`;
}

export function reviseDraft(
  input: ValidationOk['value'],
  deps: ReviseDraftDeps,
): ReviseDraftResponse {
  const cached = deps.idempotencyRepo.get(input.idempotencyKey);
  if (cached) {
    return { ...cached, resultKind: 'replayed' };
  }

  const existing = deps.draftRepo.findById(input.draftId);
  if (!existing) {
    return {
      ok: false,
      code: ERROR_CODES.DRAFT_NOT_FOUND,
      message: `draft not found: ${input.draftId}`,
      idempotencyKey: input.idempotencyKey,
    };
  }

  const now = deps.now ? deps.now() : new Date();
  const nextRevision = input.revision ?? existing.revision + 1;

  const updated: MoldDraft = {
    draftId: existing.draftId,
    name: input.name ?? existing.name,
    spec: input.spec ?? existing.spec,
    revision: nextRevision,
    status: 'draft',
    updatedBy: input.operator,
    updatedAt: now.toISOString(),
  };

  deps.draftRepo.save(updated);

  const receiptId = deps.newReceiptId
    ? deps.newReceiptId()
    : defaultReceiptId(updated.draftId, input.idempotencyKey, updated.revision);

  const response: ReviseDraftResponse = {
    ok: true,
    code: 'OK',
    message: 'draft revised',
    receiptId,
    idempotencyKey: input.idempotencyKey,
    resultKind: 'revised',
    draft: updated,
  };

  deps.idempotencyRepo.put(input.idempotencyKey, response);
  return response;
}

/* ------------------------------------------------------------------ */
/* handler 层：编排                                                     */
/* ------------------------------------------------------------------ */

export interface HandlerContext {
  draftRepo: DraftRepo;
  idempotencyRepo: IdempotencyRepo;
  now?: () => Date;
  newReceiptId?: () => string;
}

export function createReviseDraftHandler(ctx: HandlerContext) {
  return function handler(raw: unknown): ReviseDraftResponse {
    const validated = validateRequest(raw);
    if (!validated.ok) {
      return {
        ok: false,
        code: validated.code,
        message: validated.message,
      };
    }

    try {
      return reviseDraft(validated.value, {
        draftRepo: ctx.draftRepo,
        idempotencyRepo: ctx.idempotencyRepo,
        now: ctx.now,
        newReceiptId: ctx.newReceiptId,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        ok: false,
        code: ERROR_CODES.INTERNAL_ERROR,
        message,
      };
    }
  };
}

export type ReviseDraftHandler = ReturnType<typeof createReviseDraftHandler>;
