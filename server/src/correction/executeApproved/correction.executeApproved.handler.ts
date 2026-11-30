import { randomUUID } from 'node:crypto';

/**
 * correction.executeApproved
 *
 * 审批通过后执行一条纠错单（correction）的落地动作。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 三层合并在本文件内，但职责边界清晰，错误码统一。
 */

// ---------------------------------------------------------------------------
// 错误码与错误类型
// ---------------------------------------------------------------------------

export const CorrectionErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  INVALID_STATE: 'INVALID_STATE',
  ALREADY_EXECUTED: 'ALREADY_EXECUTED',
  FORBIDDEN: 'FORBIDDEN',
  INTERNAL: 'INTERNAL',
} as const;

export type CorrectionErrorCode =
  (typeof CorrectionErrorCode)[keyof typeof CorrectionErrorCode];

export class CorrectionError extends Error {
  readonly code: CorrectionErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: CorrectionErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'CorrectionError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/** 泛型化类型守卫：入参类型必须泛型，避免收窄失败。 */
export function isCorrectionError<T>(v: T | CorrectionError): v is CorrectionError {
  return v instanceof CorrectionError;
}

// ---------------------------------------------------------------------------
// 领域模型
// ---------------------------------------------------------------------------

export type CorrectionStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'executed'
  | 'rejected';

export interface CorrectionRecord {
  id: string;
  tenantId: string;
  status: CorrectionStatus;
  approvedBy: string | null;
  approvedAt: string | null;
  executedAt: string | null;
  /** 幂等键：同一纠错单只允许执行一次，重复提交返回既有结果。 */
  executionId: string | null;
  payload: Record<string, unknown>;
  version: number;
}

export interface ExecuteApprovedRequest {
  tenantId: string;
  correctionId: string;
  operatorId: string;
  /** 客户端幂等键，重复提交时用于识别。 */
  idempotencyKey: string;
  /** 可选备注。 */
  comment?: string;
}

export interface ExecuteApprovedResponse {
  correctionId: string;
  status: CorrectionStatus;
  executionId: string;
  executedAt: string;
  /** true 表示本次为幂等重放，未产生新的副作用。 */
  replayed: boolean;
}

// ---------------------------------------------------------------------------
// Repo 层（数据访问）
// ---------------------------------------------------------------------------

export interface CorrectionRepo {
  findById(tenantId: string, correctionId: string): Promise<CorrectionRecord | null>;
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CorrectionRecord | null>;
  /** 乐观锁更新：version 不匹配返回 null。 */
  markExecuted(
    tenantId: string,
    correctionId: string,
    expectedVersion: number,
    patch: {
      executionId: string;
      executedAt: string;
      operatorId: string;
      comment?: string;
    },
  ): Promise<CorrectionRecord | null>;
}

/** 内存实现，供测试与本地运行；生产由 DDL 生成的表结构实现替换。 */
export function createInMemoryCorrectionRepo(
  seed: readonly CorrectionRecord[] = [],
): CorrectionRepo {
  const store = new Map<string, CorrectionRecord>();
  const keyOf = (tenantId: string, correctionId: string): string =>
    `${tenantId}::${correctionId}`;

  for (const rec of seed) {
    store.set(keyOf(rec.tenantId, rec.id), { ...rec });
  }

  return {
    async findById(tenantId, correctionId) {
      const found = store.get(keyOf(tenantId, correctionId));
      return found ? { ...found } : null;
    },
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      for (const rec of store.values()) {
        if (rec.tenantId === tenantId && rec.executionId === idempotencyKey) {
          return { ...rec };
        }
      }
      return null;
    },
    async markExecuted(tenantId, correctionId, expectedVersion, patch) {
      const key = keyOf(tenantId, correctionId);
      const current = store.get(key);
      if (!current) return null;
      if (current.version !== expectedVersion) return null;
      const next: CorrectionRecord = {
        ...current,
        status: 'executed',
        executedAt: patch.executedAt,
        executionId: patch.executionId,
        version: current.version + 1,
      };
      store.set(key, next);
      return { ...next };
    },
  };
}

// ---------------------------------------------------------------------------
// Service 层（业务规则）
// ---------------------------------------------------------------------------

export interface ExecuteApprovedDeps {
  repo: CorrectionRepo;
  /** 注入时钟，便于测试；默认 Date.now。 */
  now?: () => number;
  /** 注入 id 生成器；默认 randomUUID。两边都是函数，类型一致。 */
  newId?: () => string;
}

export interface ExecuteApprovedService {
  execute(req: ExecuteApprovedRequest): Promise<ExecuteApprovedResponse>;
}

export function createExecuteApprovedService(
  deps: ExecuteApprovedDeps,
): ExecuteApprovedService {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? randomUUID;

  return {
    async execute(req: ExecuteApprovedRequest): Promise<ExecuteApprovedResponse> {
      // 幂等：同一 idempotencyKey 已执行过，直接重放结果。
      const replay = await deps.repo.findByIdempotencyKey(
        req.tenantId,
        req.idempotencyKey,
      );
      if (replay) {
        if (replay.id !== req.correctionId) {
          throw new CorrectionError(
            CorrectionErrorCode.INVALID_ARGUMENT,
            'idempotencyKey 已被其他纠错单占用',
            { idempotencyKey: req.idempotencyKey, correctionId: replay.id },
          );
        }
        if (replay.status !== 'executed' || replay.executedAt === null) {
          throw new CorrectionError(
            CorrectionErrorCode.INTERNAL,
            '幂等记录状态异常',
            { correctionId: replay.id, status: replay.status },
          );
        }
        return {
          correctionId: replay.id,
          status: replay.status,
          executionId: req.idempotencyKey,
          executedAt: replay.executedAt,
          replayed: true,
        };
      }

      const record = await deps.repo.findById(req.tenantId, req.correctionId);
      if (!record) {
        throw new CorrectionError(
          CorrectionErrorCode.NOT_FOUND,
          '纠错单不存在',
          { correctionId: req.correctionId },
        );
      }

      if (record.status === 'executed') {
        throw new CorrectionError(
          CorrectionErrorCode.ALREADY_EXECUTED,
          '纠错单已执行',
          { correctionId: record.id },
        );
      }

      if (record.status !== 'approved') {
        throw new CorrectionError(
          CorrectionErrorCode.INVALID_STATE,
          '仅审批通过的纠错单可执行',
          { correctionId: record.id, status: record.status },
        );
      }

      if (record.approvedBy === null || record.approvedAt === null) {
        throw new CorrectionError(
          CorrectionErrorCode.INVALID_STATE,
          '审批信息缺失',
          { correctionId: record.id },
        );
      }

      const executedAt = new Date(now()).toISOString();
      const patch: {
        executionId: string;
        executedAt: string;
        operatorId: string;
        comment?: string;
      } = {
        executionId: req.idempotencyKey,
        executedAt,
        operatorId: req.operatorId,
      };
      if (req.comment !== undefined) {
        patch.comment = req.comment;
      }

      const updated = await deps.repo.markExecuted(
        req.tenantId,
        req.correctionId,
        record.version,
        patch,
      );

      if (!updated) {
        // 并发冲突：重新读取，若已被同 key 执行则视为幂等重放。
        const after = await deps.repo.findById(req.tenantId, req.correctionId);
        if (after && after.executionId === req.idempotencyKey && after.executedAt) {
          return {
            correctionId: after.id,
            status: after.status,
            executionId: req.idempotencyKey,
            executedAt: after.executedAt,
            replayed: true,
          };
        }
        throw new CorrectionError(
          CorrectionErrorCode.INVALID_STATE,
          '并发更新冲突，请重试',
          { correctionId: req.correctionId },
        );
      }

      return {
        correctionId: updated.id,
        status: updated.status,
        executionId: req.idempotencyKey,
        executedAt,
        replayed: false,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Handler 层（入参校验 + 编排）
// ---------------------------------------------------------------------------

export interface HandlerResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: { code: CorrectionErrorCode; message: string; details?: Record<string, unknown> };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** 运行时判空，不改变静态类型。 */
function isObjectLike(v: unknown): v is object {
  return v !== null && typeof v === 'object';
}

function validateRequest(input: unknown): ExecuteApprovedRequest {
  if (!isObjectLike(input)) {
    throw new CorrectionError(
      CorrectionErrorCode.INVALID_ARGUMENT,
      '请求体必须是对象',
    );
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    throw new CorrectionError(
      CorrectionErrorCode.INVALID_ARGUMENT,
      'tenantId 必填且为非空字符串',
    );
  }
  if (!isNonEmptyString(raw.correctionId)) {
    throw new CorrectionError(
      CorrectionErrorCode.INVALID_ARGUMENT,
      'correctionId 必填且为非空字符串',
    );
  }
  if (!isNonEmptyString(raw.operatorId)) {
    throw new CorrectionError(
      CorrectionErrorCode.INVALID_ARGUMENT,
      'operatorId 必填且为非空字符串',
    );
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    throw new CorrectionError(
      CorrectionErrorCode.INVALID_ARGUMENT,
      'idempotencyKey 必填且为非空字符串',
    );
  }
  if (raw.comment !== undefined && typeof raw.comment !== 'string') {
    throw new CorrectionError(
      CorrectionErrorCode.INVALID_ARGUMENT,
      'comment 必须为字符串',
    );
  }

  const req: ExecuteApprovedRequest = {
    tenantId: raw.tenantId,
    correctionId: raw.correctionId,
    operatorId: raw.operatorId,
    idempotencyKey: raw.idempotencyKey,
  };
  if (typeof raw.comment === 'string') {
    req.comment = raw.comment;
  }
  return req;
}

function statusForCode(code: CorrectionErrorCode): number {
  switch (code) {
    case CorrectionErrorCode.INVALID_ARGUMENT:
      return 400;
    case CorrectionErrorCode.FORBIDDEN:
      return 403;
    case CorrectionErrorCode.NOT_FOUND:
      return 404;
    case CorrectionErrorCode.INVALID_STATE:
    case CorrectionErrorCode.ALREADY_EXECUTED:
      return 409;
    case CorrectionErrorCode.INTERNAL:
    default:
      return 500;
  }
}

export interface ExecuteApprovedHandler {
  handle(input: unknown): Promise<HandlerResult<ExecuteApprovedResponse>>;
}

export function createExecuteApprovedHandler(
  service: ExecuteApprovedService,
): ExecuteApprovedHandler {
  return {
    async handle(input: unknown): Promise<HandlerResult<ExecuteApprovedResponse>> {
      let req: ExecuteApprovedRequest;
      try {
        req = validateRequest(input);
      } catch (err) {
        if (isCorrectionError(err)) {
          return {
            ok: false,
            status: statusForCode(err.code),
            error: { code: err.code, message: err.message, details: err.details },
          };
        }
        return {
          ok: false,
          status: 500,
          error: {
            code: CorrectionErrorCode.INTERNAL,
            message: '参数校验内部错误',
          },
        };
      }

      try {
        const data = await service.execute(req);
        return { ok: true, status: 200, data };
      } catch (err) {
        if (isCorrectionError(err)) {
          return {
            ok: false,
            status: statusForCode(err.code),
            error: { code: err.code, message: err.message, details: err.details },
          };
        }
        const message = err instanceof Error ? err.message : '未知错误';
        return {
          ok: false,
          status: 500,
          error: { code: CorrectionErrorCode.INTERNAL, message },
        };
      }
    },
  };
}

/** 便捷装配：默认内存 repo + service + handler。 */
export function createExecuteApprovedHandlerWithRepo(
  seed: readonly CorrectionRecord[] = [],
  deps: Partial<Omit<ExecuteApprovedDeps, 'repo'>> = {},
): ExecuteApprovedHandler {
  const repo = createInMemoryCorrectionRepo(seed);
  const service = createExecuteApprovedService({ repo, ...deps });
  return createExecuteApprovedHandler(service);
}
