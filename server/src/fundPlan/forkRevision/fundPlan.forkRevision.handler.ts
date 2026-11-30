import { randomUUID } from 'node:crypto';

export type FundPlanRevisionStatus = 'draft' | 'active' | 'archived';

export interface FundPlanRevisionRecord {
  readonly revisionId: string;
  readonly planId: string;
  readonly revisionNo: number;
  readonly status: FundPlanRevisionStatus;
  readonly sourceRevisionId: string | null;
  readonly forkedFromRevisionId: string | null;
  readonly createdAt: string;
  readonly createdBy: string;
}

export interface ForkRevisionRequest {
  readonly planId: string;
  readonly sourceRevisionId: string;
  readonly operatorId: string;
  readonly idempotencyKey: string;
  readonly remark?: string;
}

export interface ForkRevisionResponse {
  readonly revisionId: string;
  readonly planId: string;
  readonly revisionNo: number;
  readonly status: FundPlanRevisionStatus;
  readonly forkedFromRevisionId: string;
  readonly createdAt: string;
  readonly idempotentReplay: boolean;
}

export type FundPlanErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PLAN_NOT_FOUND'
  | 'SOURCE_REVISION_NOT_FOUND'
  | 'SOURCE_REVISION_NOT_ACTIVE'
  | 'IDEMPOTENCY_CONFLICT';

export class FundPlanError extends Error {
  public readonly code: FundPlanErrorCode;
  public readonly details: Record<string, unknown>;

  public constructor(code: FundPlanErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'FundPlanError';
    this.code = code;
    this.details = details;
  }
}

export interface FundPlanRepo {
  findPlan(planId: string): Promise<{ planId: string } | null>;
  findRevision(revisionId: string): Promise<FundPlanRevisionRecord | null>;
  listRevisions(planId: string): Promise<readonly FundPlanRevisionRecord[]>;
  findByIdempotencyKey(planId: string, idempotencyKey: string): Promise<FundPlanRevisionRecord | null>;
  insertRevision(record: FundPlanRevisionRecord, idempotencyKey: string): Promise<FundPlanRevisionRecord>;
}

export class InMemoryFundPlanRepo implements FundPlanRepo {
  private readonly plans = new Map<string, { planId: string }>();
  private readonly revisions = new Map<string, FundPlanRevisionRecord>();
  private readonly idempotency = new Map<string, string>();

  public seedPlan(planId: string): void {
    this.plans.set(planId, { planId });
  }

  public seedRevision(record: FundPlanRevisionRecord): void {
    this.revisions.set(record.revisionId, record);
  }

  public async findPlan(planId: string): Promise<{ planId: string } | null> {
    return this.plans.get(planId) ?? null;
  }

  public async findRevision(revisionId: string): Promise<FundPlanRevisionRecord | null> {
    return this.revisions.get(revisionId) ?? null;
  }

  public async listRevisions(planId: string): Promise<readonly FundPlanRevisionRecord[]> {
    return [...this.revisions.values()].filter((r) => r.planId === planId);
  }

  public async findByIdempotencyKey(
    planId: string,
    idempotencyKey: string,
  ): Promise<FundPlanRevisionRecord | null> {
    const revisionId = this.idempotency.get(`${planId}::${idempotencyKey}`);
    if (revisionId === undefined) {
      return null;
    }
    return this.revisions.get(revisionId) ?? null;
  }

  public async insertRevision(
    record: FundPlanRevisionRecord,
    idempotencyKey: string,
  ): Promise<FundPlanRevisionRecord> {
    this.revisions.set(record.revisionId, record);
    this.idempotency.set(`${record.planId}::${idempotencyKey}`, record.revisionId);
    return record;
  }
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new FundPlanError('INVALID_ARGUMENT', `${field} must be a non-empty string`, { field });
  }
  return value.trim();
}

function assertId(value: unknown, field: string): string {
  const raw = assertNonEmptyString(value, field);
  if (!ID_PATTERN.test(raw)) {
    throw new FundPlanError('INVALID_ARGUMENT', `${field} has invalid format`, { field, value: raw });
  }
  return raw;
}

function assertIdempotencyKey(value: unknown): string {
  const raw = assertNonEmptyString(value, 'idempotencyKey');
  if (!IDEMPOTENCY_PATTERN.test(raw)) {
    throw new FundPlanError('INVALID_ARGUMENT', 'idempotencyKey has invalid format', {
      field: 'idempotencyKey',
      value: raw,
    });
  }
  return raw;
}

function assertOptionalRemark(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new FundPlanError('INVALID_ARGUMENT', 'remark must be a string', { field: 'remark' });
  }
  const trimmed = value.trim();
  if (trimmed.length > 500) {
    throw new FundPlanError('INVALID_ARGUMENT', 'remark exceeds max length 500', { field: 'remark' });
  }
  return trimmed.length === 0 ? undefined : trimmed;
}

export interface ValidatedForkRevisionInput {
  readonly planId: string;
  readonly sourceRevisionId: string;
  readonly operatorId: string;
  readonly idempotencyKey: string;
  readonly remark?: string;
}

export function validateForkRevisionRequest(input: unknown): ValidatedForkRevisionInput {
  if (typeof input !== 'object' || input === null) {
    throw new FundPlanError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  const planId = assertId(raw['planId'], 'planId');
  const sourceRevisionId = assertId(raw['sourceRevisionId'], 'sourceRevisionId');
  const operatorId = assertId(raw['operatorId'], 'operatorId');
  const idempotencyKey = assertIdempotencyKey(raw['idempotencyKey']);
  const remark = assertOptionalRemark(raw['remark']);
  const validated: ValidatedForkRevisionInput = {
    planId,
    sourceRevisionId,
    operatorId,
    idempotencyKey,
    ...(remark === undefined ? {} : { remark }),
  };
  return validated;
}

export interface ForkRevisionDeps {
  readonly repo: FundPlanRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export class ForkRevisionService {
  private readonly repo: FundPlanRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  public constructor(deps: ForkRevisionDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  public async forkRevision(input: ValidatedForkRevisionInput): Promise<ForkRevisionResponse> {
    const plan = await this.repo.findPlan(input.planId);
    if (plan === null) {
      throw new FundPlanError('PLAN_NOT_FOUND', 'fund plan not found', { planId: input.planId });
    }

    const existing = await this.repo.findByIdempotencyKey(input.planId, input.idempotencyKey);
    if (existing !== null) {
      if (existing.forkedFromRevisionId !== input.sourceRevisionId) {
        throw new FundPlanError(
          'IDEMPOTENCY_CONFLICT',
          'idempotency key already used with different source revision',
          { planId: input.planId, idempotencyKey: input.idempotencyKey },
        );
      }
      return {
        revisionId: existing.revisionId,
        planId: existing.planId,
        revisionNo: existing.revisionNo,
        status: existing.status,
        forkedFromRevisionId: input.sourceRevisionId,
        createdAt: existing.createdAt,
        idempotentReplay: true,
      };
    }

    const source = await this.repo.findRevision(input.sourceRevisionId);
    if (source === null || source.planId !== input.planId) {
      throw new FundPlanError('SOURCE_REVISION_NOT_FOUND', 'source revision not found', {
        planId: input.planId,
        sourceRevisionId: input.sourceRevisionId,
      });
    }
    if (source.status !== 'active') {
      throw new FundPlanError('SOURCE_REVISION_NOT_ACTIVE', 'source revision is not active', {
        sourceRevisionId: input.sourceRevisionId,
        status: source.status,
      });
    }

    const revisions = await this.repo.listRevisions(input.planId);
    const maxRevisionNo = revisions.reduce((acc, r) => (r.revisionNo > acc ? r.revisionNo : acc), 0);
    const createdAt = this.now().toISOString();
    const record: FundPlanRevisionRecord = {
      revisionId: this.newId(),
      planId: input.planId,
      revisionNo: maxRevisionNo + 1,
      status: 'draft',
      sourceRevisionId: input.sourceRevisionId,
      forkedFromRevisionId: input.sourceRevisionId,
      createdAt,
      createdBy: input.operatorId,
    };
    const inserted = await this.repo.insertRevision(record, input.idempotencyKey);
    return {
      revisionId: inserted.revisionId,
      planId: inserted.planId,
      revisionNo: inserted.revisionNo,
      status: inserted.status,
      forkedFromRevisionId: input.sourceRevisionId,
      createdAt: inserted.createdAt,
      idempotentReplay: false,
    };
  }
}

export interface HandlerResult<T> {
  readonly ok: boolean;
  readonly status: number;
  readonly data?: T;
  readonly error?: { readonly code: FundPlanErrorCode; readonly message: string; readonly details: Record<string, unknown> };
}

export interface ForkRevisionHandler {
  handle(input: unknown): Promise<HandlerResult<ForkRevisionResponse>>;
}

export function createForkRevisionHandler(deps: ForkRevisionDeps): ForkRevisionHandler {
  const service = new ForkRevisionService(deps);
  return {
    async handle(input: unknown): Promise<HandlerResult<ForkRevisionResponse>> {
      try {
        const validated = validateForkRevisionRequest(input);
        const data = await service.forkRevision(validated);
        return { ok: true, status: data.idempotentReplay ? 200 : 201, data };
      } catch (err) {
        if (err instanceof FundPlanError) {
          const status = err.code === 'INVALID_ARGUMENT' ? 400 : err.code === 'PLAN_NOT_FOUND' || err.code === 'SOURCE_REVISION_NOT_FOUND' ? 404 : 409;
          return { ok: false, status, error: { code: err.code, message: err.message, details: err.details } };
        }
        throw err;
      }
    },
  };
}
