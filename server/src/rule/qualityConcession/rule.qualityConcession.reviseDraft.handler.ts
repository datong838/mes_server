import { randomUUID } from 'node:crypto';

/**
 * rule.qualityConcession.reviseDraft
 *
 * 修订质量让步（Quality Concession）草稿。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（内存数据访问）。
 * 依赖上游 createDraft 的草稿存储约定：草稿以 id 标识，回执含 receiptId / idempotencyKey / resultKind。
 */

export type ResultKind = 'created' | 'revised' | 'replayed';

export interface ReviseDraftRequest {
  /** 草稿 ID（必填） */
  draftId: string;
  /** 幂等键（必填，重复提交返回同一结果） */
  idempotencyKey: string;
  /** 修订后的让步原因 */
  reason?: string;
  /** 修订后的让步数量 */
  quantity?: number;
  /** 修订后的客户/供应商编码 */
  partnerCode?: string;
  /** 修订后的产品编码 */
  productCode?: string;
  /** 修订后的备注 */
  remark?: string;
  /** 期望的草稿版本号（乐观锁，可选） */
  expectedVersion?: number;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  updatedAt: string;
}

export interface ErrorResponse {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ErrorResponse };

export interface QualityConcessionDraft {
  draftId: string;
  reason: string;
  quantity: number;
  partnerCode: string;
  productCode: string;
  remark: string;
  version: number;
  updatedAt: string;
}

/** 幂等记录：key -> 已产生的响应 */
export interface IdempotencyRecord {
  idempotencyKey: string;
  draftId: string;
  response: ReviseDraftResponse;
}

/** 数据访问层（内存实现，便于测试注入） */
export interface DraftRepo {
  findById(draftId: string): QualityConcessionDraft | undefined;
  save(draft: QualityConcessionDraft): void;
  findIdempotency(idempotencyKey: string): IdempotencyRecord | undefined;
  saveIdempotency(record: IdempotencyRecord): void;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly drafts = new Map<string, QualityConcessionDraft>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  constructor(seed?: QualityConcessionDraft[]) {
    if (seed) {
      for (const d of seed) {
        this.drafts.set(d.draftId, { ...d });
      }
    }
  }

  findById(draftId: string): QualityConcessionDraft | undefined {
    const found = this.drafts.get(draftId);
    return found ? { ...found } : undefined;
  }

  save(draft: QualityConcessionDraft): void {
    this.drafts.set(draft.draftId, { ...draft });
  }

  findIdempotency(idempotencyKey: string): IdempotencyRecord | undefined {
    const found = this.idempotency.get(idempotencyKey);
    return found ? { ...found, response: { ...found.response } } : undefined;
  }

  saveIdempotency(record: IdempotencyRecord): void {
    this.idempotency.set(record.idempotencyKey, {
      ...record,
      response: { ...record.response },
    });
  }
}

const ERR = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  INTERNAL: 'INTERNAL',
} as const;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPositiveNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isNonNegativeInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/** 入参校验：返回规范化后的请求或错误 */
export function validateRequest(
  raw: unknown,
): HandlerResult<ReviseDraftRequest> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      error: { code: ERR.INVALID_ARGUMENT, message: 'request body must be an object' },
    };
  }
  const body = raw as Record<string, unknown>;

  if (!isNonEmptyString(body['draftId'])) {
    return {
      ok: false,
      error: { code: ERR.INVALID_ARGUMENT, message: 'draftId is required and must be a non-empty string' },
    };
  }
  if (!isNonEmptyString(body['idempotencyKey'])) {
    return {
      ok: false,
      error: { code: ERR.INVALID_ARGUMENT, message: 'idempotencyKey is required and must be a non-empty string' },
    };
  }

  const req: ReviseDraftRequest = {
    draftId: body['draftId'].trim(),
    idempotencyKey: body['idempotencyKey'].trim(),
  };

  if (body['reason'] !== undefined) {
    if (!isNonEmptyString(body['reason'])) {
      return {
        ok: false,
        error: { code: ERR.INVALID_ARGUMENT, message: 'reason must be a non-empty string when provided' },
      };
    }
    req.reason = body['reason'].trim();
  }

  if (body['quantity'] !== undefined) {
    if (!isPositiveNumber(body['quantity'])) {
      return {
        ok: false,
        error: { code: ERR.INVALID_ARGUMENT, message: 'quantity must be a positive finite number when provided' },
      };
    }
    req.quantity = body['quantity'];
  }

  if (body['partnerCode'] !== undefined) {
    if (!isNonEmptyString(body['partnerCode'])) {
      return {
        ok: false,
        error: { code: ERR.INVALID_ARGUMENT, message: 'partnerCode must be a non-empty string when provided' },
      };
    }
    req.partnerCode = body['partnerCode'].trim();
  }

  if (body['productCode'] !== undefined) {
    if (!isNonEmptyString(body['productCode'])) {
      return {
        ok: false,
        error: { code: ERR.INVALID_ARGUMENT, message: 'productCode must be a non-empty string when provided' },
      };
    }
    req.productCode = body['productCode'].trim();
  }

  if (body['remark'] !== undefined) {
    if (typeof body['remark'] !== 'string') {
      return {
        ok: false,
        error: { code: ERR.INVALID_ARGUMENT, message: 'remark must be a string when provided' },
      };
    }
    req.remark = body['remark'];
  }

  if (body['expectedVersion'] !== undefined) {
    if (!isNonNegativeInteger(body['expectedVersion'])) {
      return {
        ok: false,
        error: { code: ERR.INVALID_ARGUMENT, message: 'expectedVersion must be a non-negative integer when provided' },
      };
    }
    req.expectedVersion = body['expectedVersion'];
  }

  const hasAnyChange =
    req.reason !== undefined ||
    req.quantity !== undefined ||
    req.partnerCode !== undefined ||
    req.productCode !== undefined ||
    req.remark !== undefined;

  if (!hasAnyChange) {
    return {
      ok: false,
      error: { code: ERR.INVALID_ARGUMENT, message: 'at least one field to revise must be provided' },
    };
  }

  return { ok: true, value: req };
}

/** 业务层：执行修订 */
export function reviseDraft(
  repo: DraftRepo,
  req: ReviseDraftRequest,
  now: () => string = () => new Date().toISOString(),
): HandlerResult<ReviseDraftResponse> {
  const existingIdem = repo.findIdempotency(req.idempotencyKey);
  if (existingIdem) {
    if (existingIdem.draftId !== req.draftId) {
      return {
        ok: false,
        error: {
          code: ERR.IDEMPOTENCY_CONFLICT,
          message: 'idempotencyKey already used for a different draft',
          details: { idempotencyKey: req.idempotencyKey, draftId: existingIdem.draftId },
        },
      };
    }
    return {
      ok: true,
      value: { ...existingIdem.response, resultKind: 'replayed' },
    };
  }

  const draft = repo.findById(req.draftId);
  if (!draft) {
    return {
      ok: false,
      error: {
        code: ERR.NOT_FOUND,
        message: 'quality concession draft not found',
        details: { draftId: req.draftId },
      },
    };
  }

  if (req.expectedVersion !== undefined && req.expectedVersion !== draft.version) {
    return {
      ok: false,
      error: {
        code: ERR.VERSION_CONFLICT,
        message: 'draft version mismatch',
        details: { expectedVersion: req.expectedVersion, actualVersion: draft.version },
      },
    };
  }

  const updated: QualityConcessionDraft = {
    ...draft,
    reason: req.reason ?? draft.reason,
    quantity: req.quantity ?? draft.quantity,
    partnerCode: req.partnerCode ?? draft.partnerCode,
    productCode: req.productCode ?? draft.productCode,
    remark: req.remark ?? draft.remark,
    version: draft.version + 1,
    updatedAt: now(),
  };

  repo.save(updated);

  const response: ReviseDraftResponse = {
    receiptId: randomUUID(),
    idempotencyKey: req.idempotencyKey,
    resultKind: 'revised',
    draftId: updated.draftId,
    version: updated.version,
    updatedAt: updated.updatedAt,
  };

  repo.saveIdempotency({
    idempotencyKey: req.idempotencyKey,
    draftId: updated.draftId,
    response,
  });

  return { ok: true, value: response };
}

/** handler：校验 + 编排 */
export function handler(
  raw: unknown,
  repo: DraftRepo = defaultRepo,
): HandlerResult<ReviseDraftResponse> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  try {
    return reviseDraft(repo, validated.value);
  } catch (e) {
    return {
      ok: false,
      error: {
        code: ERR.INTERNAL,
        message: 'unexpected error while revising draft',
        details: { cause: e instanceof Error ? e.message : String(e) },
      },
    };
  }
}

/** 默认进程内仓库（生产环境由上层注入持久化实现） */
export const defaultRepo: DraftRepo = new InMemoryDraftRepo();

export default handler;
