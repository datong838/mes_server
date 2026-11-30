import { randomUUID } from 'node:crypto';

export type ImprovementPlanDraftStatus = 'draft';

export interface CreatePlanDraftRequest {
  tenantId: string;
  improvementId: string;
  title: string;
  description?: string;
  ownerId?: string;
  dueDate?: string;
  requestedBy: string;
  idempotencyKey: string;
}

export interface ImprovementPlanDraft {
  planDraftId: string;
  tenantId: string;
  improvementId: string;
  title: string;
  description: string | null;
  ownerId: string | null;
  dueDate: string | null;
  status: ImprovementPlanDraftStatus;
  createdBy: string;
  createdAt: string;
}

export interface CreatePlanDraftResponse {
  planDraft: ImprovementPlanDraft;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_DATE'
  | 'IMPROVEMENT_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface ImprovementRecord {
  improvementId: string;
  tenantId: string;
}

export interface PlanDraftRepo {
  findImprovement(tenantId: string, improvementId: string): Promise<ImprovementRecord | null>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ImprovementPlanDraft | null>;
  insert(draft: ImprovementPlanDraft, idempotencyKey: string): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: PlanDraftRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    return false;
  }
  return parsed.toISOString().slice(0, 10) === value;
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

function validate(input: unknown): HandlerResult<CreatePlanDraftRequest> {
  if (typeof input !== 'object' || input === null) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  const required: Array<keyof CreatePlanDraftRequest> = [
    'tenantId',
    'improvementId',
    'title',
    'requestedBy',
    'idempotencyKey',
  ];
  for (const field of required) {
    if (!isNonEmptyString(raw[field])) {
      return fail('MISSING_FIELD', `field '${field}' is required and must be a non-empty string`, {
        field,
      });
    }
  }

  const optionalStringFields: Array<'description' | 'ownerId'> = ['description', 'ownerId'];
  for (const field of optionalStringFields) {
    const value = raw[field];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return fail('INVALID_ARGUMENT', `field '${field}' must be a string when provided`, { field });
    }
  }

  const dueDateRaw = raw['dueDate'];
  if (dueDateRaw !== undefined && dueDateRaw !== null) {
    if (typeof dueDateRaw !== 'string' || !isValidIsoDate(dueDateRaw)) {
      return fail('INVALID_DATE', "field 'dueDate' must be a valid ISO date (YYYY-MM-DD)", {
        field: 'dueDate',
      });
    }
  }

  const title = (raw['title'] as string).trim();
  if (title.length > 200) {
    return fail('INVALID_ARGUMENT', "field 'title' must be at most 200 characters", {
      field: 'title',
    });
  }

  const description = typeof raw['description'] === 'string' ? raw['description'].trim() : null;
  const ownerId = typeof raw['ownerId'] === 'string' && raw['ownerId'].trim().length > 0
    ? raw['ownerId'].trim()
    : null;

  return {
    ok: true,
    value: {
      tenantId: (raw['tenantId'] as string).trim(),
      improvementId: (raw['improvementId'] as string).trim(),
      title,
      description: description && description.length > 0 ? description : undefined,
      ownerId: ownerId ?? undefined,
      dueDate: typeof dueDateRaw === 'string' ? dueDateRaw : undefined,
      requestedBy: (raw['requestedBy'] as string).trim(),
      idempotencyKey: (raw['idempotencyKey'] as string).trim(),
    },
  };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

export async function createPlanDraft(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<CreatePlanDraftResponse>> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;

  const clock = deps.clock ?? defaultClock;
  const idGenerator = deps.idGenerator ?? defaultIdGenerator;

  const existing = await deps.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
  if (existing) {
    if (existing.improvementId !== req.improvementId) {
      return fail(
        'IDEMPOTENCY_CONFLICT',
        'idempotency key already used for a different improvement',
        { idempotencyKey: req.idempotencyKey },
      );
    }
    return { ok: true, value: { planDraft: existing, idempotentReplay: true } };
  }

  const improvement = await deps.repo.findImprovement(req.tenantId, req.improvementId);
  if (!improvement) {
    return fail('IMPROVEMENT_NOT_FOUND', 'improvement not found for tenant', {
      improvementId: req.improvementId,
    });
  }

  const draft: ImprovementPlanDraft = {
    planDraftId: idGenerator.next(),
    tenantId: req.tenantId,
    improvementId: req.improvementId,
    title: req.title,
    description: req.description ?? null,
    ownerId: req.ownerId ?? null,
    dueDate: req.dueDate ?? null,
    status: 'draft',
    createdBy: req.requestedBy,
    createdAt: clock.now().toISOString(),
  };

  await deps.repo.insert(draft, req.idempotencyKey);

  return { ok: true, value: { planDraft: draft, idempotentReplay: false } };
}

export class InMemoryPlanDraftRepo implements PlanDraftRepo {
  private readonly improvements = new Map<string, ImprovementRecord>();
  private readonly byIdempotencyKey = new Map<string, ImprovementPlanDraft>();

  seedImprovement(record: ImprovementRecord): void {
    this.improvements.set(`${record.tenantId}:${record.improvementId}`, record);
  }

  async findImprovement(tenantId: string, improvementId: string): Promise<ImprovementRecord | null> {
    return this.improvements.get(`${tenantId}:${improvementId}`) ?? null;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ImprovementPlanDraft | null> {
    return this.byIdempotencyKey.get(`${tenantId}:${idempotencyKey}`) ?? null;
  }

  async insert(draft: ImprovementPlanDraft, idempotencyKey: string): Promise<void> {
    const key = `${draft.tenantId}:${idempotencyKey}`;
    if (this.byIdempotencyKey.has(key)) {
      throw new Error(`duplicate idempotency key: ${idempotencyKey}`);
    }
    this.byIdempotencyKey.set(key, draft);
  }
}
