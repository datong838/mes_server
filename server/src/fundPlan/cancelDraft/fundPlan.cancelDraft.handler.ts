import { randomUUID } from 'node:crypto';

/**
 * fundPlan.cancelDraft
 *
 * 撤销（作废）一张草稿状态的资金计划。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 数据访问通过注入的 FundPlanRepo 完成，便于测试与真实 DB 适配。
 */

export type FundPlanStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

export interface FundPlanRecord {
  id: string;
  tenantId: string;
  planNo: string;
  status: FundPlanStatus;
  version: number;
  updatedAt: string;
}

export interface CancelDraftRequest {
  tenantId: string;
  planId: string;
  operatorId: string;
  reason?: string;
  /** 幂等键：同一 key 重复提交返回首次结果 */
  idempotencyKey: string;
}

export interface CancelDraftResponse {
  planId: string;
  planNo: string;
  status: FundPlanStatus;
  version: number;
  cancelledAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INVALID_STATUS'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/** 数据访问层接口（由 DDL 冻结表结构适配实现） */
export interface FundPlanRepo {
  findById(tenantId: string, planId: string): Promise<FundPlanRecord | null>;
  /** 乐观锁更新：仅当 version 匹配且状态为 DRAFT 时生效，返回更新后的记录或 null */
  cancelDraft(
    tenantId: string,
    planId: string,
    expectedVersion: number,
    operatorId: string,
    reason: string | null,
    cancelledAt: string,
  ): Promise<FundPlanRecord | null>;
}

/** 幂等记录存储 */
export interface IdempotencyStore {
  get(tenantId: string, key: string): Promise<CancelDraftResponse | null>;
  put(tenantId: string, key: string, value: CancelDraftResponse): Promise<void>;
}

export interface HandlerDeps {
  repo: FundPlanRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
  newId?: () => string;
}

const MAX_REASON_LEN = 500;
const MAX_ID_LEN = 128;

function isNonEmptyString(v: unknown, maxLen: number): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= maxLen;
}

/** 入参校验：返回规范化后的请求或错误 */
export function validateRequest(input: unknown): HandlerResult<CancelDraftRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId, MAX_ID_LEN)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required', details: { field: 'tenantId' } } };
  }
  if (!isNonEmptyString(raw.planId, MAX_ID_LEN)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'planId is required', details: { field: 'planId' } } };
  }
  if (!isNonEmptyString(raw.operatorId, MAX_ID_LEN)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required', details: { field: 'operatorId' } } };
  }
  if (!isNonEmptyString(raw.idempotencyKey, MAX_ID_LEN)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required', details: { field: 'idempotencyKey' } } };
  }
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string' || raw.reason.length > MAX_REASON_LEN) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `reason must be a string <= ${MAX_REASON_LEN} chars`, details: { field: 'reason' } } };
    }
  }

  return {
    ok: true,
    data: {
      tenantId: raw.tenantId.trim(),
      planId: raw.planId.trim(),
      operatorId: raw.operatorId.trim(),
      idempotencyKey: raw.idempotencyKey.trim(),
      reason: typeof raw.reason === 'string' && raw.reason.trim().length > 0 ? raw.reason.trim() : undefined,
    },
  };
}

/** 业务层：执行撤销草稿 */
export async function cancelDraftService(
  req: CancelDraftRequest,
  deps: HandlerDeps,
): Promise<HandlerResult<CancelDraftResponse>> {
  const now = deps.now ?? (() => new Date());

  // 幂等：先查已处理结果
  const existing = await deps.idempotency.get(req.tenantId, req.idempotencyKey);
  if (existing) {
    if (existing.planId !== req.planId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for another plan',
          details: { idempotencyKey: req.idempotencyKey },
        },
      };
    }
    return { ok: true, data: { ...existing, idempotentReplay: true } };
  }

  const record = await deps.repo.findById(req.tenantId, req.planId);
  if (!record) {
    return { ok: false, error: { code: 'NOT_FOUND', message: 'fund plan not found', details: { planId: req.planId } } };
  }
  if (record.status === 'CANCELLED') {
    // 已撤销：视为幂等成功
    const replay: CancelDraftResponse = {
      planId: record.id,
      planNo: record.planNo,
      status: record.status,
      version: record.version,
      cancelledAt: record.updatedAt,
      idempotentReplay: true,
    };
    await deps.idempotency.put(req.tenantId, req.idempotencyKey, replay);
    return { ok: true, data: replay };
  }
  if (record.status !== 'DRAFT') {
    return {
      ok: false,
      error: {
        code: 'INVALID_STATUS',
        message: `only DRAFT plan can be cancelled, current status is ${record.status}`,
        details: { planId: record.id, status: record.status },
      },
    };
  }

  const cancelledAt = now().toISOString();
  const updated = await deps.repo.cancelDraft(
    req.tenantId,
    req.planId,
    record.version,
    req.operatorId,
    req.reason ?? null,
    cancelledAt,
  );
  if (!updated) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: 'fund plan was modified concurrently, please retry',
        details: { planId: req.planId, expectedVersion: record.version },
      },
    };
  }

  const resp: CancelDraftResponse = {
    planId: updated.id,
    planNo: updated.planNo,
    status: updated.status,
    version: updated.version,
    cancelledAt: updated.updatedAt,
    idempotentReplay: false,
  };
  await deps.idempotency.put(req.tenantId, req.idempotencyKey, resp);
  return { ok: true, data: resp };
}

/** handler：入参校验 + 编排 + 错误码映射 */
export async function fundPlanCancelDraftHandler(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<CancelDraftResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  try {
    return await cancelDraftService(validated.data, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

/** 内存版 repo，供测试与本地运行使用（真实环境替换为 DB 适配） */
export class InMemoryFundPlanRepo implements FundPlanRepo {
  private readonly rows = new Map<string, FundPlanRecord>();

  constructor(seed: FundPlanRecord[] = []) {
    for (const r of seed) {
      this.rows.set(`${r.tenantId}:${r.id}`, { ...r });
    }
  }

  async findById(tenantId: string, planId: string): Promise<FundPlanRecord | null> {
    const row = this.rows.get(`${tenantId}:${planId}`);
    return row ? { ...row } : null;
  }

  async cancelDraft(
    tenantId: string,
    planId: string,
    expectedVersion: number,
    _operatorId: string,
    _reason: string | null,
    cancelledAt: string,
  ): Promise<FundPlanRecord | null> {
    const key = `${tenantId}:${planId}`;
    const row = this.rows.get(key);
    if (!row) return null;
    if (row.version !== expectedVersion || row.status !== 'DRAFT') return null;
    const next: FundPlanRecord = {
      ...row,
      status: 'CANCELLED',
      version: row.version + 1,
      updatedAt: cancelledAt,
    };
    this.rows.set(key, next);
    return { ...next };
  }
}

/** 内存版幂等存储 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly map = new Map<string, CancelDraftResponse>();

  async get(tenantId: string, key: string): Promise<CancelDraftResponse | null> {
    const v = this.map.get(`${tenantId}:${key}`);
    return v ? { ...v } : null;
  }

  async put(tenantId: string, key: string, value: CancelDraftResponse): Promise<void> {
    this.map.set(`${tenantId}:${key}`, { ...value });
  }
}

/** 便捷工厂：默认依赖 */
export function createDefaultDeps(seed: FundPlanRecord[] = []): HandlerDeps {
  return {
    repo: new InMemoryFundPlanRepo(seed),
    idempotency: new InMemoryIdempotencyStore(),
    now: () => new Date(),
    newId: () => randomUUID(),
  };
}
