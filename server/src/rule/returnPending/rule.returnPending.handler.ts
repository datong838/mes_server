import { randomUUID } from 'node:crypto';

/**
 * rule.returnPending
 * 模块 M-rule / 域 rule
 *
 * 业务：把一条规则（rule）从当前状态置为「待归还（returnPending）」状态。
 * 典型场景：规则被借出/占用后，需要登记归还动作，进入待归还队列等待审批或确认。
 *
 * 分层（单文件内）：
 *  - handler: 入参校验 + 编排 + 错误码
 *  - service: 业务规则（状态机、幂等判定）
 *  - repo:    数据访问（内存实现，接口可替换为真实 DB 适配器）
 */

/* ------------------------------------------------------------------ */
/* 错误码与错误类型                                                    */
/* ------------------------------------------------------------------ */

export const RuleReturnPendingErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  RULE_NOT_FOUND: 'RULE_NOT_FOUND',
  INVALID_STATE: 'INVALID_STATE',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  INTERNAL: 'INTERNAL',
} as const;

export type RuleReturnPendingErrorCode =
  (typeof RuleReturnPendingErrorCode)[keyof typeof RuleReturnPendingErrorCode];

export class RuleReturnPendingError extends Error {
  readonly code: RuleReturnPendingErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: RuleReturnPendingErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RuleReturnPendingError';
    this.code = code;
    this.details = details;
  }
}

/** 泛型化类型守卫：入参类型必须泛型，避免收窄失败 */
export function isRuleReturnPendingError<T>(
  value: T | RuleReturnPendingError,
): value is RuleReturnPendingError {
  return value instanceof RuleReturnPendingError;
}

/* ------------------------------------------------------------------ */
/* 领域模型                                                            */
/* ------------------------------------------------------------------ */

export type RuleStatus =
  | 'draft'
  | 'active'
  | 'lent'
  | 'returnPending'
  | 'archived';

export interface RuleRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  status: RuleStatus;
  /** 最近一次归还登记的操作幂等键 */
  lastReturnRequestId: string | null;
  updatedAt: string;
}

export interface ReturnPendingRequest {
  /** 规则 ID */
  ruleId: string;
  /** 租户 ID */
  tenantId: string;
  /** 幂等键：同一 ruleId + requestId 重复提交返回同一结果 */
  requestId: string;
  /** 归还备注（可选） */
  remark?: string;
  /** 操作人 */
  operatorId: string;
}

export interface ReturnPendingResponse {
  ruleId: string;
  tenantId: string;
  status: RuleStatus;
  requestId: string;
  /** 本次调用是否命中幂等（true 表示重复提交，未产生新变更） */
  idempotent: boolean;
  updatedAt: string;
}

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface RuleRepo {
  findById(tenantId: string, ruleId: string): Promise<RuleRecord | null>;
  save(record: RuleRecord): Promise<RuleRecord>;
}

export class InMemoryRuleRepo implements RuleRepo {
  private readonly store = new Map<string, RuleRecord>();

  private key(tenantId: string, ruleId: string): string {
    return `${tenantId}::${ruleId}`;
  }

  async findById(tenantId: string, ruleId: string): Promise<RuleRecord | null> {
    const found = this.store.get(this.key(tenantId, ruleId));
    return found ? { ...found } : null;
  }

  async save(record: RuleRecord): Promise<RuleRecord> {
    const copy: RuleRecord = { ...record };
    this.store.set(this.key(record.tenantId, record.id), copy);
    return { ...copy };
  }

  /** 测试/种子数据辅助 */
  seed(record: RuleRecord): void {
    this.store.set(this.key(record.tenantId, record.id), { ...record });
  }
}

/* ------------------------------------------------------------------ */
/* 依赖注入                                                            */
/* ------------------------------------------------------------------ */

export interface RuleReturnPendingDeps {
  repo: RuleRepo;
  /** 时钟，返回 ISO 字符串 */
  now?: () => string;
  /** ID 生成器（本卡不需要生成新 ID，但保留以便扩展） */
  newId?: () => string;
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertRequest(input: unknown): ReturnPendingRequest {
  if (input == null || typeof input !== 'object') {
    throw new RuleReturnPendingError(
      RuleReturnPendingErrorCode.INVALID_ARGUMENT,
      'request body must be an object',
    );
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.ruleId)) {
    throw new RuleReturnPendingError(
      RuleReturnPendingErrorCode.INVALID_ARGUMENT,
      'ruleId is required and must be a non-empty string',
      { field: 'ruleId' },
    );
  }
  if (!isNonEmptyString(raw.tenantId)) {
    throw new RuleReturnPendingError(
      RuleReturnPendingErrorCode.INVALID_ARGUMENT,
      'tenantId is required and must be a non-empty string',
      { field: 'tenantId' },
    );
  }
  if (!isNonEmptyString(raw.requestId)) {
    throw new RuleReturnPendingError(
      RuleReturnPendingErrorCode.INVALID_ARGUMENT,
      'requestId is required and must be a non-empty string',
      { field: 'requestId' },
    );
  }
  if (!isNonEmptyString(raw.operatorId)) {
    throw new RuleReturnPendingError(
      RuleReturnPendingErrorCode.INVALID_ARGUMENT,
      'operatorId is required and must be a non-empty string',
      { field: 'operatorId' },
    );
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    throw new RuleReturnPendingError(
      RuleReturnPendingErrorCode.INVALID_ARGUMENT,
      'remark must be a string when provided',
      { field: 'remark' },
    );
  }

  const req: ReturnPendingRequest = {
    ruleId: raw.ruleId,
    tenantId: raw.tenantId,
    requestId: raw.requestId,
    operatorId: raw.operatorId,
  };
  if (typeof raw.remark === 'string') {
    req.remark = raw.remark;
  }
  return req;
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

/** 允许进入 returnPending 的源状态 */
const ALLOWED_SOURCE_STATUSES: ReadonlySet<RuleStatus> = new Set<RuleStatus>([
  'active',
  'lent',
]);

export class RuleReturnPendingService {
  private readonly repo: RuleRepo;
  private readonly now: () => string;

  constructor(deps: RuleReturnPendingDeps) {
    this.repo = deps.repo;
    // 三元/空值合并两分支类型一致：都是 () => string
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  async execute(req: ReturnPendingRequest): Promise<ReturnPendingResponse> {
    const record = await this.repo.findById(req.tenantId, req.ruleId);
    if (record == null) {
      throw new RuleReturnPendingError(
        RuleReturnPendingErrorCode.RULE_NOT_FOUND,
        `rule not found: ${req.ruleId}`,
        { ruleId: req.ruleId, tenantId: req.tenantId },
      );
    }

    // 幂等：同一 requestId 重复提交，直接返回既有结果
    if (record.lastReturnRequestId === req.requestId) {
      return {
        ruleId: record.id,
        tenantId: record.tenantId,
        status: record.status,
        requestId: req.requestId,
        idempotent: true,
        updatedAt: record.updatedAt,
      };
    }

    // 已处于 returnPending 但 requestId 不同：视为冲突，避免并发覆盖
    if (record.status === 'returnPending') {
      throw new RuleReturnPendingError(
        RuleReturnPendingErrorCode.IDEMPOTENCY_CONFLICT,
        'rule is already in returnPending with a different requestId',
        { ruleId: record.id, currentRequestId: record.lastReturnRequestId },
      );
    }

    if (!ALLOWED_SOURCE_STATUSES.has(record.status)) {
      throw new RuleReturnPendingError(
        RuleReturnPendingErrorCode.INVALID_STATE,
        `rule status ${record.status} cannot transition to returnPending`,
        { ruleId: record.id, status: record.status },
      );
    }

    const updatedAt = this.now();
    const next: RuleRecord = {
      ...record,
      status: 'returnPending',
      lastReturnRequestId: req.requestId,
      updatedAt,
    };
    const saved = await this.repo.save(next);

    return {
      ruleId: saved.id,
      tenantId: saved.tenantId,
      status: saved.status,
      requestId: req.requestId,
      idempotent: false,
      updatedAt: saved.updatedAt,
    };
  }
}

/* ------------------------------------------------------------------ */
/* handler 层                                                          */
/* ------------------------------------------------------------------ */

export interface HandlerResult<T> {
  ok: boolean;
  data?: T;
  error?: { code: RuleReturnPendingErrorCode; message: string; details?: Record<string, unknown> };
}

export interface RuleReturnPendingHandler {
  handle(input: unknown): Promise<HandlerResult<ReturnPendingResponse>>;
}

export function createRuleReturnPendingHandler(
  deps: RuleReturnPendingDeps,
): RuleReturnPendingHandler {
  const service = new RuleReturnPendingService(deps);

  return {
    async handle(input: unknown): Promise<HandlerResult<ReturnPendingResponse>> {
      try {
        const req = assertRequest(input);
        const data = await service.execute(req);
        return { ok: true, data };
      } catch (err: unknown) {
        if (isRuleReturnPendingError(err)) {
          const failure: HandlerResult<ReturnPendingResponse> = {
            ok: false,
            error: { code: err.code, message: err.message },
          };
          if (err.details !== undefined) {
            failure.error = {
              code: err.code,
              message: err.message,
              details: err.details,
            };
          }
          return failure;
        }
        const message = err instanceof Error ? err.message : 'unknown error';
        return {
          ok: false,
          error: { code: RuleReturnPendingErrorCode.INTERNAL, message },
        };
      }
    },
  };
}

/** 便捷默认实例工厂（供上层装配使用） */
export function createDefaultRuleReturnPendingHandler(): RuleReturnPendingHandler {
  return createRuleReturnPendingHandler({
    repo: new InMemoryRuleRepo(),
    now: () => new Date().toISOString(),
    newId: () => randomUUID(),
  });
}
