import { randomUUID } from 'node:crypto';

/**
 * formula.returnPending
 *
 * 将一条已提交（submitted）的配方版本回退为待处理（pending）状态。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 本文件内合并三层，但职责边界清晰，错误码显式。
 */

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export type FormulaStatus = 'draft' | 'pending' | 'submitted' | 'approved' | 'rejected';

export interface FormulaVersionRecord {
  id: string;
  formulaId: string;
  tenantId: string;
  version: number;
  status: FormulaStatus;
  updatedAt: string;
}

export interface ReturnPendingRequest {
  tenantId: string;
  formulaId: string;
  versionId: string;
  reason?: string;
  /** 幂等键：同一 key 重复提交返回首次结果 */
  idempotencyKey: string;
  operatorId: string;
}

export interface ReturnPendingResponse {
  versionId: string;
  formulaId: string;
  status: FormulaStatus;
  previousStatus: FormulaStatus;
  updatedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INVALID_STATE_TRANSITION'
  | 'TENANT_MISMATCH'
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

// ---------------------------------------------------------------------------
// repo 层：数据访问（内存实现，接口与冻结表结构对齐，可替换为真实 DB）
// ---------------------------------------------------------------------------

export interface FormulaVersionRepo {
  findById(tenantId: string, versionId: string): Promise<FormulaVersionRecord | null>;
  updateStatus(
    tenantId: string,
    versionId: string,
    status: FormulaStatus,
    updatedAt: string,
  ): Promise<FormulaVersionRecord>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<ReturnPendingResponse | null>;
  put(tenantId: string, key: string, value: ReturnPendingResponse): Promise<void>;
}

export class InMemoryFormulaVersionRepo implements FormulaVersionRepo {
  private readonly store = new Map<string, FormulaVersionRecord>();

  constructor(seed: FormulaVersionRecord[] = []) {
    for (const rec of seed) {
      this.store.set(this.key(rec.tenantId, rec.id), { ...rec });
    }
  }

  private key(tenantId: string, versionId: string): string {
    return `${tenantId}::${versionId}`;
  }

  async findById(tenantId: string, versionId: string): Promise<FormulaVersionRecord | null> {
    const rec = this.store.get(this.key(tenantId, versionId));
    return rec ? { ...rec } : null;
  }

  async updateStatus(
    tenantId: string,
    versionId: string,
    status: FormulaStatus,
    updatedAt: string,
  ): Promise<FormulaVersionRecord> {
    const k = this.key(tenantId, versionId);
    const rec = this.store.get(k);
    if (!rec) {
      throw new Error(`record not found: ${versionId}`);
    }
    const next: FormulaVersionRecord = { ...rec, status, updatedAt };
    this.store.set(k, next);
    return { ...next };
  }
}

export class InMemoryIdempotencyRepo implements IdempotencyRepo {
  private readonly store = new Map<string, ReturnPendingResponse>();

  private key(tenantId: string, key: string): string {
    return `${tenantId}::${key}`;
  }

  async get(tenantId: string, key: string): Promise<ReturnPendingResponse | null> {
    const v = this.store.get(this.key(tenantId, key));
    return v ? { ...v } : null;
  }

  async put(tenantId: string, key: string, value: ReturnPendingResponse): Promise<void> {
    this.store.set(this.key(tenantId, key), { ...value });
  }
}

// ---------------------------------------------------------------------------
// service 层：业务规则
// ---------------------------------------------------------------------------

const ALLOWED_FROM: ReadonlySet<FormulaStatus> = new Set<FormulaStatus>(['submitted', 'approved']);

export interface FormulaReturnPendingServiceDeps {
  versionRepo: FormulaVersionRepo;
  idempotencyRepo: IdempotencyRepo;
  now?: () => Date;
}

export class FormulaReturnPendingService {
  private readonly versionRepo: FormulaVersionRepo;
  private readonly idempotencyRepo: IdempotencyRepo;
  private readonly now: () => Date;

  constructor(deps: FormulaReturnPendingServiceDeps) {
    this.versionRepo = deps.versionRepo;
    this.idempotencyRepo = deps.idempotencyRepo;
    this.now = deps.now ?? (() => new Date());
  }

  async execute(req: ReturnPendingRequest): Promise<HandlerResult<ReturnPendingResponse>> {
    // 幂等：先查已处理结果
    const replay = await this.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
    if (replay) {
      if (replay.versionId !== req.versionId || replay.formulaId !== req.formulaId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotency key reused with different payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, data: { ...replay, idempotentReplay: true } };
    }

    const record = await this.versionRepo.findById(req.tenantId, req.versionId);
    if (!record) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'formula version not found',
          details: { versionId: req.versionId },
        },
      };
    }

    if (record.tenantId !== req.tenantId) {
      return {
        ok: false,
        error: {
          code: 'TENANT_MISMATCH',
          message: 'tenant mismatch for formula version',
          details: { versionId: req.versionId },
        },
      };
    }

    if (record.formulaId !== req.formulaId) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'formulaId does not match version record',
          details: { expected: record.formulaId, actual: req.formulaId },
        },
      };
    }

    if (!ALLOWED_FROM.has(record.status)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_STATE_TRANSITION',
          message: `cannot return to pending from status '${record.status}'`,
          details: { currentStatus: record.status },
        },
      };
    }

    const previousStatus = record.status;
    const updatedAt = this.now().toISOString();
    const updated = await this.versionRepo.updateStatus(
      req.tenantId,
      req.versionId,
      'pending',
      updatedAt,
    );

    const response: ReturnPendingResponse = {
      versionId: updated.id,
      formulaId: updated.formulaId,
      status: updated.status,
      previousStatus,
      updatedAt: updated.updatedAt,
      idempotentReplay: false,
    };

    await this.idempotencyRepo.put(req.tenantId, req.idempotencyKey, response);
    return { ok: true, data: response };
  }
}

// ---------------------------------------------------------------------------
// handler 层：入参校验 + 编排
// ---------------------------------------------------------------------------

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ReturnPendingRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  const required: Array<keyof ReturnPendingRequest> = [
    'tenantId',
    'formulaId',
    'versionId',
    'idempotencyKey',
    'operatorId',
  ];
  for (const field of required) {
    if (!isNonEmptyString(raw[field])) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `field '${field}' is required and must be a non-empty string`,
          details: { field },
        },
      };
    }
  }

  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: "field 'reason' must be a string when provided",
        details: { field: 'reason' },
      },
    };
  }

  const req: ReturnPendingRequest = {
    tenantId: (raw.tenantId as string).trim(),
    formulaId: (raw.formulaId as string).trim(),
    versionId: (raw.versionId as string).trim(),
    idempotencyKey: (raw.idempotencyKey as string).trim(),
    operatorId: (raw.operatorId as string).trim(),
  };
  if (typeof raw.reason === 'string') {
    req.reason = raw.reason;
  }
  return { ok: true, data: req };
}

export interface FormulaReturnPendingHandlerDeps {
  versionRepo?: FormulaVersionRepo;
  idempotencyRepo?: IdempotencyRepo;
  now?: () => Date;
}

export class FormulaReturnPendingHandler {
  private readonly service: FormulaReturnPendingService;

  constructor(deps: FormulaReturnPendingHandlerDeps = {}) {
    this.service = new FormulaReturnPendingService({
      versionRepo: deps.versionRepo ?? new InMemoryFormulaVersionRepo(),
      idempotencyRepo: deps.idempotencyRepo ?? new InMemoryIdempotencyRepo(),
      ...(deps.now ? { now: deps.now } : {}),
    });
  }

  async handle(input: unknown): Promise<HandlerResult<ReturnPendingResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await this.service.execute(validated.data);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'unexpected failure while returning formula to pending',
          details: { cause: message, traceId: randomUUID() },
        },
      };
    }
  }
}

export const formulaReturnPendingHandler = new FormulaReturnPendingHandler();

export async function formulaReturnPending(
  input: unknown,
): Promise<HandlerResult<ReturnPendingResponse>> {
  return formulaReturnPendingHandler.handle(input);
}
