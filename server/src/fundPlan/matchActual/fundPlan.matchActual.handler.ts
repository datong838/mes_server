import { randomUUID } from 'node:crypto';

export type MatchActualErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PLAN_NOT_FOUND'
  | 'AMOUNT_MISMATCH'
  | 'DUPLICATE_REQUEST'
  | 'INTERNAL_ERROR';

export interface MatchActualRequest {
  readonly requestId: string;
  readonly planId: string;
  readonly actualAmount: number;
  readonly currency: string;
  readonly matchedAt?: string;
}

export interface MatchActualResult {
  readonly matchId: string;
  readonly planId: string;
  readonly actualAmount: number;
  readonly currency: string;
  readonly status: 'MATCHED';
  readonly matchedAt: string;
}

export interface MatchActualResponse {
  readonly ok: boolean;
  readonly code?: MatchActualErrorCode;
  readonly message?: string;
  readonly data?: MatchActualResult;
}

export interface FundPlanRecord {
  readonly planId: string;
  readonly plannedAmount: number;
  readonly currency: string;
  readonly status: 'OPEN' | 'CLOSED';
}

export interface MatchRecord {
  readonly matchId: string;
  readonly requestId: string;
  readonly planId: string;
  readonly actualAmount: number;
  readonly currency: string;
  readonly matchedAt: string;
}

export interface FundPlanRepo {
  findPlan(planId: string): Promise<FundPlanRecord | null>;
  findMatchByRequestId(requestId: string): Promise<MatchRecord | null>;
  insertMatch(record: MatchRecord): Promise<void>;
}

export interface MatchActualDeps {
  readonly repo: FundPlanRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PLAN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: MatchActualErrorCode, message: string): MatchActualResponse {
  return { ok: false, code, message };
}

function validate(input: unknown): { ok: true; value: MatchActualRequest } | { ok: false; response: MatchActualResponse } {
  if (!isPlainObject(input)) {
    return { ok: false, response: fail('INVALID_ARGUMENT', 'request body must be an object') };
  }
  const { requestId, planId, actualAmount, currency, matchedAt } = input;
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    return { ok: false, response: fail('INVALID_ARGUMENT', 'requestId must be 8-64 chars of [A-Za-z0-9_-]') };
  }
  if (typeof planId !== 'string' || !PLAN_ID_RE.test(planId)) {
    return { ok: false, response: fail('INVALID_ARGUMENT', 'planId must be 1-64 chars of [A-Za-z0-9_-]') };
  }
  if (typeof actualAmount !== 'number' || !Number.isFinite(actualAmount) || actualAmount <= 0) {
    return { ok: false, response: fail('INVALID_ARGUMENT', 'actualAmount must be a positive finite number') };
  }
  if (typeof currency !== 'string' || !CURRENCY_RE.test(currency)) {
    return { ok: false, response: fail('INVALID_ARGUMENT', 'currency must be a 3-letter uppercase ISO code') };
  }
  if (matchedAt !== undefined) {
    if (typeof matchedAt !== 'string' || Number.isNaN(Date.parse(matchedAt))) {
      return { ok: false, response: fail('INVALID_ARGUMENT', 'matchedAt must be an ISO date string') };
    }
  }
  const value: MatchActualRequest = {
    requestId,
    planId,
    actualAmount,
    currency,
    ...(matchedAt !== undefined ? { matchedAt } : {}),
  };
  return { ok: true, value };
}

export class MatchActualService {
  private readonly repo: FundPlanRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: MatchActualDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async matchActual(req: MatchActualRequest): Promise<MatchActualResponse> {
    const existing = await this.repo.findMatchByRequestId(req.requestId);
    if (existing) {
      if (existing.planId !== req.planId || existing.actualAmount !== req.actualAmount || existing.currency !== req.currency) {
        return fail('DUPLICATE_REQUEST', 'requestId already used with different payload');
      }
      return {
        ok: true,
        data: {
          matchId: existing.matchId,
          planId: existing.planId,
          actualAmount: existing.actualAmount,
          currency: existing.currency,
          status: 'MATCHED',
          matchedAt: existing.matchedAt,
        },
      };
    }

    const plan = await this.repo.findPlan(req.planId);
    if (!plan) {
      return fail('PLAN_NOT_FOUND', `fund plan ${req.planId} not found`);
    }
    if (plan.status !== 'OPEN') {
      return fail('AMOUNT_MISMATCH', `fund plan ${req.planId} is not open`);
    }
    if (plan.currency !== req.currency) {
      return fail('AMOUNT_MISMATCH', `currency mismatch: plan=${plan.currency} actual=${req.currency}`);
    }
    if (req.actualAmount > plan.plannedAmount) {
      return fail('AMOUNT_MISMATCH', `actualAmount ${req.actualAmount} exceeds plannedAmount ${plan.plannedAmount}`);
    }

    const matchedAt = req.matchedAt ?? this.now().toISOString();
    const record: MatchRecord = {
      matchId: this.newId(),
      requestId: req.requestId,
      planId: req.planId,
      actualAmount: req.actualAmount,
      currency: req.currency,
      matchedAt,
    };
    await this.repo.insertMatch(record);

    return {
      ok: true,
      data: {
        matchId: record.matchId,
        planId: record.planId,
        actualAmount: record.actualAmount,
        currency: record.currency,
        status: 'MATCHED',
        matchedAt: record.matchedAt,
      },
    };
  }
}

export async function handleMatchActual(deps: MatchActualDeps, input: unknown): Promise<MatchActualResponse> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated.response;
  }
  try {
    const service = new MatchActualService(deps);
    return await service.matchActual(validated.value);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL_ERROR', message);
  }
}
