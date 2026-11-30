import { randomUUID } from 'node:crypto';

export type ReverseMatchErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_REQUEST'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface ReverseMatchRequest {
  readonly tenantId: string;
  readonly fundPlanId: string;
  readonly targetAmount: number;
  readonly currency: string;
  readonly requestId?: string;
  readonly idempotencyKey?: string;
}

export interface ReverseMatchCandidate {
  readonly planItemId: string;
  readonly amount: number;
  readonly score: number;
}

export interface ReverseMatchResponse {
  readonly requestId: string;
  readonly fundPlanId: string;
  readonly matched: boolean;
  readonly totalMatched: number;
  readonly candidates: readonly ReverseMatchCandidate[];
}

export interface ReverseMatchError {
  readonly code: ReverseMatchErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type ReverseMatchResult =
  | { readonly ok: true; readonly value: ReverseMatchResponse }
  | { readonly ok: false; readonly error: ReverseMatchError };

export interface FundPlanItemRow {
  readonly planItemId: string;
  readonly fundPlanId: string;
  readonly tenantId: string;
  readonly amount: number;
  readonly currency: string;
  readonly status: string;
}

export interface FundPlanRepo {
  findPlanItems(tenantId: string, fundPlanId: string): Promise<readonly FundPlanItemRow[]>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ReverseMatchResponse | undefined>;
  set(key: string, value: ReverseMatchResponse): Promise<void>;
}

export interface ReverseMatchDeps {
  readonly repo: FundPlanRepo;
  readonly idempotency: IdempotencyStore;
  readonly now?: () => Date;
}

const CURRENCY_PATTERN = /^[A-Z]{3}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function validateReverseMatchRequest(input: unknown): ReverseMatchResult | ReverseMatchRequest {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required', details: { field: 'tenantId' } } };
  }
  if (!isNonEmptyString(raw.fundPlanId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'fundPlanId is required', details: { field: 'fundPlanId' } } };
  }
  if (!isPositiveFiniteNumber(raw.targetAmount)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'targetAmount must be a positive number', details: { field: 'targetAmount' } } };
  }
  if (!isNonEmptyString(raw.currency) || !CURRENCY_PATTERN.test(raw.currency)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'currency must be a 3-letter ISO code', details: { field: 'currency' } } };
  }
  if (raw.requestId !== undefined && !isNonEmptyString(raw.requestId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'requestId must be a non-empty string when provided', details: { field: 'requestId' } } };
  }
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string when provided', details: { field: 'idempotencyKey' } } };
  }
  return {
    tenantId: raw.tenantId.trim(),
    fundPlanId: raw.fundPlanId.trim(),
    targetAmount: raw.targetAmount,
    currency: raw.currency,
    requestId: raw.requestId !== undefined ? raw.requestId.trim() : undefined,
    idempotencyKey: raw.idempotencyKey !== undefined ? raw.idempotencyKey.trim() : undefined,
  };
}

function buildIdempotencyKey(req: ReverseMatchRequest): string {
  if (req.idempotencyKey !== undefined) {
    return `fundPlan.reverseMatch:${req.tenantId}:${req.idempotencyKey}`;
  }
  return `fundPlan.reverseMatch:${req.tenantId}:${req.fundPlanId}:${req.currency}:${req.targetAmount}`;
}

export async function reverseMatchService(
  req: ReverseMatchRequest,
  deps: ReverseMatchDeps,
): Promise<ReverseMatchResult> {
  const key = buildIdempotencyKey(req);
  const cached = await deps.idempotency.get(key);
  if (cached !== undefined) {
    return { ok: true, value: cached };
  }

  const items = await deps.repo.findPlanItems(req.tenantId, req.fundPlanId);
  if (items.length === 0) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'no fund plan items found for the given fundPlanId',
        details: { fundPlanId: req.fundPlanId },
      },
    };
  }

  const eligible = items.filter(
    (item) => item.tenantId === req.tenantId && item.currency === req.currency && item.status === 'ACTIVE',
  );

  const candidates: ReverseMatchCandidate[] = [];
  let remaining = req.targetAmount;
  for (const item of eligible) {
    if (remaining <= 0) {
      break;
    }
    const take = Math.min(item.amount, remaining);
    if (take <= 0) {
      continue;
    }
    candidates.push({
      planItemId: item.planItemId,
      amount: take,
      score: Number((take / req.targetAmount).toFixed(6)),
    });
    remaining -= take;
  }

  const totalMatched = Number(candidates.reduce((sum, c) => sum + c.amount, 0).toFixed(6));
  const response: ReverseMatchResponse = {
    requestId: req.requestId ?? randomUUID(),
    fundPlanId: req.fundPlanId,
    matched: totalMatched > 0,
    totalMatched,
    candidates,
  };

  await deps.idempotency.set(key, response);
  return { ok: true, value: response };
}

export async function reverseMatchHandler(
  input: unknown,
  deps: ReverseMatchDeps,
): Promise<ReverseMatchResult> {
  const validated = validateReverseMatchRequest(input);
  if ('ok' in validated) {
    return validated;
  }
  try {
    return await reverseMatchService(validated, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export function createInMemoryRepo(rows: readonly FundPlanItemRow[]): FundPlanRepo {
  return {
    async findPlanItems(tenantId: string, fundPlanId: string): Promise<readonly FundPlanItemRow[]> {
      return rows.filter((r) => r.tenantId === tenantId && r.fundPlanId === fundPlanId);
    },
  };
}

export function createInMemoryIdempotencyStore(): IdempotencyStore {
  const store = new Map<string, ReverseMatchResponse>();
  return {
    async get(key: string): Promise<ReverseMatchResponse | undefined> {
      return store.get(key);
    },
    async set(key: string, value: ReverseMatchResponse): Promise<void> {
      store.set(key, value);
    },
  };
}
