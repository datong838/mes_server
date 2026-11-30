import { createHash } from 'node:crypto';

/**
 * customerAuthority.recordClaim
 *
 * 记录客户授权认领（claim）事件。
 *
 * 分层：
 *  - handler: 入参校验 + 编排 + 错误码
 *  - service: 业务规则（幂等、状态机）
 *  - repo:    数据访问（内存实现，接口按冻结表结构，可替换为真实 DB 适配器）
 */

export type ClaimStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface RecordClaimInput {
  /** 幂等键，客户端生成，重复提交返回首次结果 */
  idempotencyKey: string;
  /** 客户 ID */
  customerId: string;
  /** 授权主体（渠道/门店）ID */
  authorityId: string;
  /** 认领人 ID */
  claimantId: string;
  /** 认领备注，可选 */
  remark?: string;
}

export interface ClaimRecord {
  claimId: string;
  idempotencyKey: string;
  customerId: string;
  authorityId: string;
  claimantId: string;
  remark: string | null;
  status: ClaimStatus;
  createdAt: string;
}

export interface RecordClaimResponse {
  claimId: string;
  status: ClaimStatus;
  createdAt: string;
  /** 是否为幂等重放（true 表示命中已有记录） */
  replayed: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface ClaimRepo {
  findByIdempotencyKey(key: string): Promise<ClaimRecord | null>;
  insert(record: ClaimRecord): Promise<void>;
}

export class InMemoryClaimRepo implements ClaimRepo {
  private readonly byKey = new Map<string, ClaimRecord>();

  async findByIdempotencyKey(key: string): Promise<ClaimRecord | null> {
    return this.byKey.get(key) ?? null;
  }

  async insert(record: ClaimRecord): Promise<void> {
    if (this.byKey.has(record.idempotencyKey)) {
      throw new Error(`duplicate idempotencyKey: ${record.idempotencyKey}`);
    }
    this.byKey.set(record.idempotencyKey, record);
  }
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export interface IdGenerator {
  next(): string;
}

export const hashIdGenerator: IdGenerator = {
  next(): string {
    const seed = `${Date.now()}-${Math.random()}`;
    return createHash('sha256').update(seed).digest('hex').slice(0, 32);
  },
};

export class ClaimService {
  constructor(
    private readonly repo: ClaimRepo,
    private readonly clock: Clock = systemClock,
    private readonly ids: IdGenerator = hashIdGenerator,
  ) {}

  async recordClaim(input: RecordClaimInput): Promise<RecordClaimResponse> {
    const existing = await this.repo.findByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      return {
        claimId: existing.claimId,
        status: existing.status,
        createdAt: existing.createdAt,
        replayed: true,
      };
    }

    const record: ClaimRecord = {
      claimId: this.ids.next(),
      idempotencyKey: input.idempotencyKey,
      customerId: input.customerId,
      authorityId: input.authorityId,
      claimantId: input.claimantId,
      remark: input.remark ?? null,
      status: 'PENDING',
      createdAt: this.clock.now().toISOString(),
    };

    await this.repo.insert(record);

    return {
      claimId: record.claimId,
      status: record.status,
      createdAt: record.createdAt,
      replayed: false,
    };
  }
}

/* ------------------------------------------------------------------ */
/* handler 层                                                          */
/* ------------------------------------------------------------------ */

const MAX_ID_LEN = 128;
const MAX_REMARK_LEN = 512;

function isNonEmptyString(v: unknown, maxLen: number): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= maxLen;
}

function validate(raw: unknown): HandlerResult<RecordClaimInput> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'payload must be an object' },
    };
  }

  const obj = raw as Record<string, unknown>;
  const fields: Array<[keyof RecordClaimInput, number]> = [
    ['idempotencyKey', MAX_ID_LEN],
    ['customerId', MAX_ID_LEN],
    ['authorityId', MAX_ID_LEN],
    ['claimantId', MAX_ID_LEN],
  ];

  for (const [field, maxLen] of fields) {
    if (!isNonEmptyString(obj[field], maxLen)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `field '${field}' must be a non-empty string (max ${maxLen})`,
          details: { field },
        },
      };
    }
  }

  if (obj.remark !== undefined && obj.remark !== null) {
    if (typeof obj.remark !== 'string' || obj.remark.length > MAX_REMARK_LEN) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `field 'remark' must be a string (max ${MAX_REMARK_LEN})`,
          details: { field: 'remark' },
        },
      };
    }
  }

  const input: RecordClaimInput = {
    idempotencyKey: obj.idempotencyKey as string,
    customerId: obj.customerId as string,
    authorityId: obj.authorityId as string,
    claimantId: obj.claimantId as string,
  };
  if (typeof obj.remark === 'string') {
    input.remark = obj.remark;
  }

  return { ok: true, data: input };
}

export interface RecordClaimHandlerDeps {
  service: ClaimService;
}

export function createRecordClaimHandler(deps: RecordClaimHandlerDeps) {
  return async function recordClaim(raw: unknown): Promise<HandlerResult<RecordClaimResponse>> {
    const parsed = validate(raw);
    if (!parsed.ok) {
      return parsed;
    }

    try {
      const data = await deps.service.recordClaim(parsed.data);
      return { ok: true, data };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      if (message.startsWith('duplicate idempotencyKey')) {
        return {
          ok: false,
          error: {
            code: 'DUPLICATE_CONFLICT',
            message: 'concurrent duplicate submission detected',
            details: { idempotencyKey: parsed.data.idempotencyKey },
          },
        };
      }
      return {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message },
      };
    }
  };
}

export type RecordClaimHandler = ReturnType<typeof createRecordClaimHandler>;
