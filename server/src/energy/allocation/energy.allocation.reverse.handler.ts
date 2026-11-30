import { randomUUID } from 'node:crypto';

/**
 * energy.allocation.reverse
 *
 * 反向冲销一条能源分摊记录（allocation）。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 三层合并在本文件内，但职责边界清晰，错误码显式。
 */

// ---------------------------------------------------------------------------
// 领域类型
// ---------------------------------------------------------------------------

export type AllocationStatus = 'active' | 'reversed';

export interface AllocationRecord {
  id: string;
  tenantId: string;
  period: string;
  status: AllocationStatus;
  amount: number;
  reversedBy: string | null;
  reversedAt: string | null;
  version: number;
}

export interface ReverseAllocationRequest {
  tenantId: string;
  allocationId: string;
  reason: string;
  /** 幂等键：同一 key 重复提交返回首次结果 */
  idempotencyKey: string;
}

export interface ReverseAllocationResponse {
  allocationId: string;
  status: AllocationStatus;
  reversedAt: string;
  reversalId: string;
  idempotentReplay: boolean;
}

// ---------------------------------------------------------------------------
// 错误模型
// ---------------------------------------------------------------------------

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, string>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

/** 泛型化类型守卫：入参类型必须泛型，避免收窄失败 */
export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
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
// repo 层（内存实现，接口按冻结表结构；真实环境替换为 SQL 访问）
// ---------------------------------------------------------------------------

export interface AllocationRepo {
  findById(tenantId: string, allocationId: string): Promise<AllocationRecord | null>;
  markReversed(
    tenantId: string,
    allocationId: string,
    expectedVersion: number,
    reversalId: string,
    reversedAt: string,
  ): Promise<AllocationRecord | null>;
  findReversalByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ReverseAllocationResponse | null>;
  saveReversalIdempotency(
    tenantId: string,
    idempotencyKey: string,
    response: ReverseAllocationResponse,
  ): Promise<void>;
}

export function createInMemoryAllocationRepo(
  seed: AllocationRecord[] = [],
): AllocationRepo {
  const records = new Map<string, AllocationRecord>();
  for (const r of seed) {
    records.set(`${r.tenantId}:${r.id}`, { ...r });
  }
  const idempotency = new Map<string, ReverseAllocationResponse>();

  return {
    async findById(tenantId, allocationId) {
      const found = records.get(`${tenantId}:${allocationId}`);
      return found ? { ...found } : null;
    },
    async markReversed(tenantId, allocationId, expectedVersion, reversalId, reversedAt) {
      const key = `${tenantId}:${allocationId}`;
      const current = records.get(key);
      if (!current) return null;
      if (current.version !== expectedVersion) return null;
      const next: AllocationRecord = {
        ...current,
        status: 'reversed',
        reversedBy: reversalId,
        reversedAt,
        version: current.version + 1,
      };
      records.set(key, next);
      return { ...next };
    },
    async findReversalByIdempotencyKey(tenantId, idempotencyKey) {
      const found = idempotency.get(`${tenantId}:${idempotencyKey}`);
      return found ? { ...found } : null;
    },
    async saveReversalIdempotency(tenantId, idempotencyKey, response) {
      idempotency.set(`${tenantId}:${idempotencyKey}`, { ...response });
    },
  };
}

// ---------------------------------------------------------------------------
// service 层（业务规则）
// ---------------------------------------------------------------------------

export interface ReverseDeps {
  repo: AllocationRepo;
  newId?: () => string;
  now?: () => Date;
}

export interface AllocationService {
  reverse(req: ReverseAllocationRequest): Promise<HandlerResult<ReverseAllocationResponse>>;
}

export function createAllocationService(deps: ReverseDeps): AllocationService {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return {
    async reverse(req) {
      // 幂等：先查已提交结果
      const replay = await deps.repo.findReversalByIdempotencyKey(
        req.tenantId,
        req.idempotencyKey,
      );
      if (replay) {
        return { ok: true, value: { ...replay, idempotentReplay: true } };
      }

      const record = await deps.repo.findById(req.tenantId, req.allocationId);
      if (!record) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: 'allocation not found',
            details: { allocationId: req.allocationId },
          },
        };
      }

      if (record.status === 'reversed') {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'allocation already reversed',
            details: { allocationId: req.allocationId },
          },
        };
      }

      const reversalId = newId();
      const reversedAt = now().toISOString();
      const updated = await deps.repo.markReversed(
        req.tenantId,
        req.allocationId,
        record.version,
        reversalId,
        reversedAt,
      );
      if (!updated) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'concurrent modification detected',
            details: { allocationId: req.allocationId },
          },
        };
      }

      const response: ReverseAllocationResponse = {
        allocationId: updated.id,
        status: updated.status,
        reversedAt,
        reversalId,
        idempotentReplay: false,
      };
      await deps.repo.saveReversalIdempotency(
        req.tenantId,
        req.idempotencyKey,
        response,
      );
      return { ok: true, value: response };
    },
  };
}

// ---------------------------------------------------------------------------
// handler 层（入参校验 + 编排）
// ---------------------------------------------------------------------------

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ReverseAllocationRequest> {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const tenantId = raw['tenantId'];
  const allocationId = raw['allocationId'];
  const reason = raw['reason'];
  const idempotencyKey = raw['idempotencyKey'];

  if (!isNonEmptyString(tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' },
    };
  }
  if (!isNonEmptyString(allocationId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'allocationId is required' },
    };
  }
  if (!isNonEmptyString(reason)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'reason is required' },
    };
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' },
    };
  }

  return {
    ok: true,
    value: {
      tenantId: tenantId.trim(),
      allocationId: allocationId.trim(),
      reason: reason.trim(),
      idempotencyKey: idempotencyKey.trim(),
    },
  };
}

export interface ReverseHandlerDeps {
  service: AllocationService;
}

export interface ReverseHandler {
  handle(input: unknown): Promise<HandlerResult<ReverseAllocationResponse>>;
}

export function createReverseHandler(deps: ReverseHandlerDeps): ReverseHandler {
  return {
    async handle(input) {
      const validated = validateRequest(input);
      if (!validated.ok) {
        return validated;
      }
      try {
        return await deps.service.reverse(validated.value);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'unexpected error';
        return { ok: false, error: { code: 'INTERNAL', message } };
      }
    },
  };
}

/** 便捷装配：默认内存 repo + 默认 service + handler */
export function createDefaultReverseHandler(
  seed: AllocationRecord[] = [],
): ReverseHandler {
  const repo = createInMemoryAllocationRepo(seed);
  const service = createAllocationService({ repo });
  return createReverseHandler({ service });
}
