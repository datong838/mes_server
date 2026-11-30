import { randomUUID } from 'node:crypto';

export type FundPlanStatus = 'DRAFT';

export interface FundPlanDraft {
  id: string;
  planNo: string;
  name: string;
  fundSource: string;
  amount: number;
  currency: string;
  fiscalYear: number;
  status: FundPlanStatus;
  remark: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDraftRequest {
  planNo?: unknown;
  name?: unknown;
  fundSource?: unknown;
  amount?: unknown;
  currency?: unknown;
  fiscalYear?: unknown;
  remark?: unknown;
  requestId?: unknown;
}

export interface CreateDraftResponse {
  code: 'OK';
  data: FundPlanDraft;
  idempotent: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_PLAN_NO'
  | 'INTERNAL_ERROR';

export interface ErrorResponse {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; status: 200 | 201; body: CreateDraftResponse }
  | { ok: false; status: 400 | 409 | 500; body: ErrorResponse };

export interface FundPlanRepo {
  findByIdempotencyKey(key: string): Promise<FundPlanDraft | null>;
  findByPlanNo(planNo: string): Promise<FundPlanDraft | null>;
  insert(draft: FundPlanDraft, idempotencyKey: string): Promise<FundPlanDraft>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: FundPlanRepo;
  clock?: Clock;
  idGen?: IdGenerator;
}

const PLAN_NO_RE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const MAX_AMOUNT = 1_000_000_000_000;
const MIN_FISCAL_YEAR = 2000;
const MAX_FISCAL_YEAR = 2100;
const MAX_NAME_LEN = 128;
const MAX_REMARK_LEN = 512;

export interface ValidatedInput {
  planNo: string;
  name: string;
  fundSource: string;
  amount: number;
  currency: string;
  fiscalYear: number;
  remark: string | null;
  idempotencyKey: string;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(req: CreateDraftRequest):
  | { ok: true; value: ValidatedInput }
  | { ok: false; body: ErrorResponse } {
  const errors: Record<string, string> = {};

  if (!isNonEmptyString(req.planNo) || !PLAN_NO_RE.test(req.planNo.trim())) {
    errors.planNo = 'planNo must match ^[A-Z0-9][A-Z0-9_-]{2,31}$';
  }
  if (!isNonEmptyString(req.name) || req.name.trim().length > MAX_NAME_LEN) {
    errors.name = `name is required and must be <= ${MAX_NAME_LEN} chars`;
  }
  if (!isNonEmptyString(req.fundSource)) {
    errors.fundSource = 'fundSource is required';
  }
  if (typeof req.amount !== 'number' || !Number.isFinite(req.amount) || req.amount <= 0 || req.amount > MAX_AMOUNT) {
    errors.amount = `amount must be a positive finite number <= ${MAX_AMOUNT}`;
  }
  if (!isNonEmptyString(req.currency) || !CURRENCY_RE.test(req.currency.trim())) {
    errors.currency = 'currency must be a 3-letter uppercase ISO code';
  }
  if (
    typeof req.fiscalYear !== 'number' ||
    !Number.isInteger(req.fiscalYear) ||
    req.fiscalYear < MIN_FISCAL_YEAR ||
    req.fiscalYear > MAX_FISCAL_YEAR
  ) {
    errors.fiscalYear = `fiscalYear must be an integer in [${MIN_FISCAL_YEAR}, ${MAX_FISCAL_YEAR}]`;
  }
  if (req.remark !== undefined && req.remark !== null) {
    if (typeof req.remark !== 'string' || req.remark.length > MAX_REMARK_LEN) {
      errors.remark = `remark must be a string <= ${MAX_REMARK_LEN} chars`;
    }
  }
  if (req.requestId !== undefined && req.requestId !== null && !isNonEmptyString(req.requestId)) {
    errors.requestId = 'requestId must be a non-empty string when provided';
  }

  if (Object.keys(errors).length > 0) {
    return {
      ok: false,
      body: { code: 'INVALID_ARGUMENT', message: 'invalid createDraft request', details: errors },
    };
  }

  const planNo = (req.planNo as string).trim();
  const name = (req.name as string).trim();
  const fundSource = (req.fundSource as string).trim();
  const currency = (req.currency as string).trim();
  const remark = typeof req.remark === 'string' && req.remark.trim().length > 0 ? req.remark.trim() : null;
  const idempotencyKey = isNonEmptyString(req.requestId)
    ? `req:${req.requestId.trim()}`
    : `planNo:${planNo}`;

  return {
    ok: true,
    value: {
      planNo,
      name,
      fundSource,
      amount: req.amount as number,
      currency,
      fiscalYear: req.fiscalYear as number,
      remark,
      idempotencyKey,
    },
  };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGen: IdGenerator = { next: () => randomUUID() };

export function createFundPlanCreateDraftHandler(deps: HandlerDeps) {
  const clock = deps.clock ?? defaultClock;
  const idGen = deps.idGen ?? defaultIdGen;

  return async function handle(req: CreateDraftRequest): Promise<HandlerResult> {
    const validated = validate(req ?? {});
    if (!validated.ok) {
      return { ok: false, status: 400, body: validated.body };
    }
    const input = validated.value;

    try {
      const existingByKey = await deps.repo.findByIdempotencyKey(input.idempotencyKey);
      if (existingByKey) {
        return {
          ok: true,
          status: 200,
          body: { code: 'OK', data: existingByKey, idempotent: true },
        };
      }

      const existingByPlanNo = await deps.repo.findByPlanNo(input.planNo);
      if (existingByPlanNo) {
        return {
          ok: false,
          status: 409,
          body: {
            code: 'DUPLICATE_PLAN_NO',
            message: `fund plan with planNo ${input.planNo} already exists`,
            details: { planNo: input.planNo, existingId: existingByPlanNo.id },
          },
        };
      }

      const nowIso = clock.now().toISOString();
      const draft: FundPlanDraft = {
        id: idGen.next(),
        planNo: input.planNo,
        name: input.name,
        fundSource: input.fundSource,
        amount: input.amount,
        currency: input.currency,
        fiscalYear: input.fiscalYear,
        status: 'DRAFT',
        remark: input.remark,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const saved = await deps.repo.insert(draft, input.idempotencyKey);
      return {
        ok: true,
        status: 201,
        body: { code: 'OK', data: saved, idempotent: false },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        ok: false,
        status: 500,
        body: { code: 'INTERNAL_ERROR', message },
      };
    }
  };
}

export class InMemoryFundPlanRepo implements FundPlanRepo {
  private readonly byId = new Map<string, FundPlanDraft>();
  private readonly byPlanNo = new Map<string, string>();
  private readonly byIdempotencyKey = new Map<string, string>();

  async findByIdempotencyKey(key: string): Promise<FundPlanDraft | null> {
    const id = this.byIdempotencyKey.get(key);
    if (!id) return null;
    return this.byId.get(id) ?? null;
  }

  async findByPlanNo(planNo: string): Promise<FundPlanDraft | null> {
    const id = this.byPlanNo.get(planNo);
    if (!id) return null;
    return this.byId.get(id) ?? null;
  }

  async insert(draft: FundPlanDraft, idempotencyKey: string): Promise<FundPlanDraft> {
    if (this.byPlanNo.has(draft.planNo)) {
      throw new Error(`duplicate planNo ${draft.planNo}`);
    }
    this.byId.set(draft.id, draft);
    this.byPlanNo.set(draft.planNo, draft.id);
    this.byIdempotencyKey.set(idempotencyKey, draft.id);
    return draft;
  }
}
