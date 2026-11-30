import { randomUUID } from 'node:crypto';

/**
 * engineering.applyApprovedChange
 *
 * 业务：将一条已审批通过（approved）的工程变更单（Engineering Change）
 * 应用到目标实体上，写入变更应用记录，并把变更单状态推进为 applied。
 *
 * 分层（同文件内）：
 *  - handler: 入参校验 + 编排 + 错误码
 *  - service: 业务规则（状态机、幂等键）
 *  - repo:    数据访问（内存实现，接口可替换为真实 DB 适配器）
 */

// ---------------------------------------------------------------------------
// 领域类型
// ---------------------------------------------------------------------------

export type ChangeStatus = 'draft' | 'pending' | 'approved' | 'applied' | 'rejected';

export interface EngineeringChangeRecord {
  changeId: string;
  tenantId: string;
  status: ChangeStatus;
  targetType: string;
  targetId: string;
  payload: Record<string, unknown>;
  appliedAt: string | null;
  appliedBy: string | null;
  idempotencyKey: string | null;
}

export interface ApplyApprovedChangeRequest {
  tenantId: string;
  changeId: string;
  operatorId: string;
  idempotencyKey?: string;
  comment?: string;
}

export interface ApplyApprovedChangeResponse {
  changeId: string;
  status: ChangeStatus;
  appliedAt: string;
  appliedBy: string;
  applicationId: string;
  idempotentReplay: boolean;
}

// ---------------------------------------------------------------------------
// 错误模型
// ---------------------------------------------------------------------------

export type ApplyChangeErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CHANGE_NOT_FOUND'
  | 'INVALID_STATE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ApplyChangeError {
  code: ApplyChangeErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type ApplyChangeResult =
  | { ok: true; value: ApplyApprovedChangeResponse }
  | { ok: false; error: ApplyChangeError };

/** 泛型化类型守卫：入参类型必须泛型，避免收窄失败。 */
export function isApplyChangeError<T>(v: T | ApplyChangeError): v is ApplyChangeError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

// ---------------------------------------------------------------------------
// Repo 层（数据访问）
// ---------------------------------------------------------------------------

export interface EngineeringChangeRepo {
  findById(tenantId: string, changeId: string): Promise<EngineeringChangeRecord | null>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<EngineeringChangeRecord | null>;
  save(record: EngineeringChangeRecord): Promise<void>;
}

export class InMemoryEngineeringChangeRepo implements EngineeringChangeRepo {
  private readonly store = new Map<string, EngineeringChangeRecord>();

  private key(tenantId: string, changeId: string): string {
    return `${tenantId}::${changeId}`;
  }

  async findById(tenantId: string, changeId: string): Promise<EngineeringChangeRecord | null> {
    const found = this.store.get(this.key(tenantId, changeId));
    return found ? { ...found, payload: { ...found.payload } } : null;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<EngineeringChangeRecord | null> {
    for (const record of this.store.values()) {
      if (record.tenantId === tenantId && record.idempotencyKey === idempotencyKey) {
        return { ...record, payload: { ...record.payload } };
      }
    }
    return null;
  }

  async save(record: EngineeringChangeRecord): Promise<void> {
    this.store.set(this.key(record.tenantId, record.changeId), {
      ...record,
      payload: { ...record.payload },
    });
  }

  /** 测试辅助：直接播种数据。 */
  seed(record: EngineeringChangeRecord): void {
    this.store.set(this.key(record.tenantId, record.changeId), {
      ...record,
      payload: { ...record.payload },
    });
  }
}

// ---------------------------------------------------------------------------
// 依赖注入
// ---------------------------------------------------------------------------

export interface ApplyApprovedChangeDeps {
  repo: EngineeringChangeRepo;
  newId?: () => string;
  now?: () => Date;
}

// ---------------------------------------------------------------------------
// 入参校验
// ---------------------------------------------------------------------------

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): ApplyChangeResult | ApplyApprovedChangeRequest {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required', details: { field: 'tenantId' } },
    };
  }
  if (!isNonEmptyString(raw.changeId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'changeId is required', details: { field: 'changeId' } },
    };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required', details: { field: 'operatorId' } },
    };
  }
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey must be a non-empty string when provided',
        details: { field: 'idempotencyKey' },
      },
    };
  }
  if (raw.comment !== undefined && typeof raw.comment !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'comment must be a string', details: { field: 'comment' } },
    };
  }

  const req: ApplyApprovedChangeRequest = {
    tenantId: raw.tenantId,
    changeId: raw.changeId,
    operatorId: raw.operatorId,
  };
  if (isNonEmptyString(raw.idempotencyKey)) {
    req.idempotencyKey = raw.idempotencyKey;
  }
  if (typeof raw.comment === 'string') {
    req.comment = raw.comment;
  }
  return req;
}

function isRequestValid(v: ApplyChangeResult | ApplyApprovedChangeRequest): v is ApplyApprovedChangeRequest {
  return !('ok' in v);
}

// ---------------------------------------------------------------------------
// Service 层（业务）
// ---------------------------------------------------------------------------

export class ApplyApprovedChangeService {
  private readonly repo: EngineeringChangeRepo;
  private readonly newId: () => string;
  private readonly now: () => Date;

  constructor(deps: ApplyApprovedChangeDeps) {
    this.repo = deps.repo;
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? (() => new Date());
  }

  async apply(req: ApplyApprovedChangeRequest): Promise<ApplyChangeResult> {
    // 幂等：同一 tenant 下相同 idempotencyKey 直接回放
    if (req.idempotencyKey !== undefined) {
      const replay = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
      if (replay !== null) {
        if (replay.changeId !== req.changeId) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotencyKey already used for a different change',
              details: { existingChangeId: replay.changeId, requestedChangeId: req.changeId },
            },
          };
        }
        if (replay.status === 'applied' && replay.appliedAt !== null && replay.appliedBy !== null) {
          return {
            ok: true,
            value: {
              changeId: replay.changeId,
              status: replay.status,
              appliedAt: replay.appliedAt,
              appliedBy: replay.appliedBy,
              applicationId: this.newId(),
              idempotentReplay: true,
            },
          };
        }
      }
    }

    const record = await this.repo.findById(req.tenantId, req.changeId);
    if (record === null) {
      return {
        ok: false,
        error: {
          code: 'CHANGE_NOT_FOUND',
          message: 'engineering change not found',
          details: { changeId: req.changeId },
        },
      };
    }

    if (record.status === 'applied') {
      // 已应用但无幂等键命中：视为重复提交，返回当前状态（幂等语义）
      if (record.appliedAt !== null && record.appliedBy !== null) {
        return {
          ok: true,
          value: {
            changeId: record.changeId,
            status: record.status,
            appliedAt: record.appliedAt,
            appliedBy: record.appliedBy,
            applicationId: this.newId(),
            idempotentReplay: true,
          },
        };
      }
      return {
        ok: false,
        error: {
          code: 'INVALID_STATE',
          message: 'change is applied but missing application metadata',
          details: { changeId: record.changeId },
        },
      };
    }

    if (record.status !== 'approved') {
      return {
        ok: false,
        error: {
          code: 'INVALID_STATE',
          message: `change must be approved before applying, current status: ${record.status}`,
          details: { changeId: record.changeId, status: record.status },
        },
      };
    }

    const appliedAt = this.now().toISOString();
    const updated: EngineeringChangeRecord = {
      ...record,
      status: 'applied',
      appliedAt,
      appliedBy: req.operatorId,
      idempotencyKey: req.idempotencyKey ?? record.idempotencyKey,
    };
    await this.repo.save(updated);

    return {
      ok: true,
      value: {
        changeId: updated.changeId,
        status: updated.status,
        appliedAt,
        appliedBy: req.operatorId,
        applicationId: this.newId(),
        idempotentReplay: false,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Handler 层（入参校验 + 编排）
// ---------------------------------------------------------------------------

export interface ApplyApprovedChangeHandler {
  (input: unknown): Promise<ApplyChangeResult>;
}

export function createApplyApprovedChangeHandler(deps: ApplyApprovedChangeDeps): ApplyApprovedChangeHandler {
  const service = new ApplyApprovedChangeService(deps);
  return async (input: unknown): Promise<ApplyChangeResult> => {
    const validated = validateRequest(input);
    if (!isRequestValid(validated)) {
      return validated;
    }
    try {
      return await service.apply(validated);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message },
      };
    }
  };
}

export default createApplyApprovedChangeHandler;
