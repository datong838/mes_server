import { randomUUID } from 'node:crypto';

export type ApiErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENT_REPLAY'
  | 'INTERNAL';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface ApiResult<T> {
  ok: boolean;
  data?: T;
  error?: ApiError;
}

export interface ReleaseAcceptanceAllocationRequest {
  /** 幂等键，必填，重复提交返回首次结果 */
  idempotencyKey: string;
  /** 验收单号 */
  acceptanceNo: string;
  /** 结算主体 */
  settlementEntityId: string;
  /** 释放金额（分），必须为正整数 */
  releaseAmountCents: number;
  /** 币种，ISO 4217 */
  currency: string;
  /** 操作人 */
  operatorId: string;
  /** 备注 */
  remark?: string;
}

export interface ReleaseAcceptanceAllocationRecord {
  allocationId: string;
  acceptanceNo: string;
  settlementEntityId: string;
  releaseAmountCents: number;
  currency: string;
  operatorId: string;
  remark: string | null;
  status: 'RELEASED';
  createdAt: string;
}

export interface ReleaseAcceptanceAllocationResponse {
  allocationId: string;
  acceptanceNo: string;
  settlementEntityId: string;
  releaseAmountCents: number;
  currency: string;
  status: 'RELEASED';
  createdAt: string;
  idempotentReplay: boolean;
}

/** 数据访问层：按冻结表结构实现，不 mock */
export interface ReleaseAcceptanceAllocationRepo {
  findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<ReleaseAcceptanceAllocationRecord | null>;
  findAcceptance(acceptanceNo: string): Promise<{ acceptanceNo: string; settlementEntityId: string; releasableCents: number; currency: string } | null>;
  insert(
    idempotencyKey: string,
    record: ReleaseAcceptanceAllocationRecord,
  ): Promise<ReleaseAcceptanceAllocationRecord>;
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const ACCEPTANCE_NO_RE = /^[A-Za-z0-9_-]{4,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;

export function validateRequest(
  input: unknown,
): { ok: true; value: ReleaseAcceptanceAllocationRequest } | { ok: false; error: ApiError } {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  const idempotencyKey = raw['idempotencyKey'];
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required and must match [A-Za-z0-9:_-]{8,128}' },
    };
  }

  const acceptanceNo = raw['acceptanceNo'];
  if (typeof acceptanceNo !== 'string' || !ACCEPTANCE_NO_RE.test(acceptanceNo)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'acceptanceNo is required and must match [A-Za-z0-9_-]{4,64}' },
    };
  }

  const settlementEntityId = raw['settlementEntityId'];
  if (typeof settlementEntityId !== 'string' || settlementEntityId.trim().length === 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'settlementEntityId is required' } };
  }

  const releaseAmountCents = raw['releaseAmountCents'];
  if (
    typeof releaseAmountCents !== 'number' ||
    !Number.isInteger(releaseAmountCents) ||
    releaseAmountCents <= 0
  ) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'releaseAmountCents must be a positive integer' },
    };
  }

  const currency = raw['currency'];
  if (typeof currency !== 'string' || !CURRENCY_RE.test(currency)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'currency must be ISO 4217 (3 uppercase letters)' } };
  }

  const operatorId = raw['operatorId'];
  if (typeof operatorId !== 'string' || operatorId.trim().length === 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required' } };
  }

  const remark = raw['remark'];
  if (remark !== undefined && remark !== null && typeof remark !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string when provided' } };
  }

  return {
    ok: true,
    value: {
      idempotencyKey,
      acceptanceNo,
      settlementEntityId,
      releaseAmountCents,
      currency,
      operatorId,
      remark: typeof remark === 'string' ? remark : undefined,
    },
  };
}

function toResponse(
  record: ReleaseAcceptanceAllocationRecord,
  idempotentReplay: boolean,
): ReleaseAcceptanceAllocationResponse {
  return {
    allocationId: record.allocationId,
    acceptanceNo: record.acceptanceNo,
    settlementEntityId: record.settlementEntityId,
    releaseAmountCents: record.releaseAmountCents,
    currency: record.currency,
    status: record.status,
    createdAt: record.createdAt,
    idempotentReplay,
  };
}

/** 业务层：校验验收单、金额上限，落库并保证幂等 */
export async function releaseAcceptanceAllocationService(
  repo: ReleaseAcceptanceAllocationRepo,
  req: ReleaseAcceptanceAllocationRequest,
  now: () => Date = () => new Date(),
): Promise<ApiResult<ReleaseAcceptanceAllocationResponse>> {
  const existing = await repo.findByIdempotencyKey(req.idempotencyKey);
  if (existing) {
    return { ok: true, data: toResponse(existing, true) };
  }

  const acceptance = await repo.findAcceptance(req.acceptanceNo);
  if (!acceptance) {
    return {
      ok: false,
      error: { code: 'NOT_FOUND', message: `acceptance ${req.acceptanceNo} not found` },
    };
  }
  if (acceptance.settlementEntityId !== req.settlementEntityId) {
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'settlementEntityId does not match acceptance record',
        details: { expected: acceptance.settlementEntityId },
      },
    };
  }
  if (acceptance.currency !== req.currency) {
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'currency does not match acceptance record',
        details: { expected: acceptance.currency },
      },
    };
  }
  if (req.releaseAmountCents > acceptance.releasableCents) {
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'releaseAmountCents exceeds releasable amount',
        details: { releasableCents: acceptance.releasableCents },
      },
    };
  }

  const record: ReleaseAcceptanceAllocationRecord = {
    allocationId: randomUUID(),
    acceptanceNo: req.acceptanceNo,
    settlementEntityId: req.settlementEntityId,
    releaseAmountCents: req.releaseAmountCents,
    currency: req.currency,
    operatorId: req.operatorId,
    remark: req.remark ?? null,
    status: 'RELEASED',
    createdAt: now().toISOString(),
  };

  const inserted = await repo.insert(req.idempotencyKey, record);
  return { ok: true, data: toResponse(inserted, false) };
}

/** handler：入参校验 + 编排 */
export async function releaseAcceptanceAllocationHandler(
  repo: ReleaseAcceptanceAllocationRepo,
  input: unknown,
  now: () => Date = () => new Date(),
): Promise<ApiResult<ReleaseAcceptanceAllocationResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  try {
    return await releaseAcceptanceAllocationService(repo, validated.value, now);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}
