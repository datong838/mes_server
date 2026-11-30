import { randomUUID } from 'node:crypto';

export type DemandPriority = 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
export type DemandStatus = 'DRAFT';

export interface CreateDraftInput {
  tenantId: string;
  requesterId: string;
  title: string;
  description?: string;
  priority?: DemandPriority;
  expectedDeliveryDate?: string;
  idempotencyKey: string;
}

export interface DemandDraft {
  id: string;
  tenantId: string;
  requesterId: string;
  title: string;
  description: string;
  priority: DemandPriority;
  expectedDeliveryDate: string | null;
  status: DemandStatus;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'FIELD_TOO_LONG'
  | 'INVALID_PRIORITY'
  | 'INVALID_DATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  field?: string;
}

export type HandlerResult<T> =
  | { ok: true; value: T; replayed: boolean }
  | { ok: false; error: HandlerError };

export interface DemandDraftRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<DemandDraft | null>;
  insert(draft: DemandDraft): Promise<DemandDraft>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: DemandDraftRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const PRIORITIES: readonly DemandPriority[] = ['LOW', 'NORMAL', 'HIGH', 'URGENT'];
const TITLE_MAX = 200;
const DESCRIPTION_MAX = 5000;
const IDEMPOTENCY_KEY_MAX = 128;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: ErrorCode, message: string, field?: string): HandlerResult<never> {
  const error: HandlerError = field === undefined ? { code, message } : { code, message, field };
  return { ok: false, error };
}

function isValidDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    return false;
  }
  return parsed.toISOString().slice(0, 10) === value;
}

interface NormalizedInput {
  tenantId: string;
  requesterId: string;
  title: string;
  description: string;
  priority: DemandPriority;
  expectedDeliveryDate: string | null;
  idempotencyKey: string;
}

function validate(input: unknown): HandlerResult<NormalizedInput> {
  if (typeof input !== 'object' || input === null) {
    return fail('INVALID_ARGUMENT', 'input must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    return fail('MISSING_FIELD', 'tenantId is required', 'tenantId');
  }
  if (!ID_PATTERN.test(raw.tenantId)) {
    return fail('INVALID_ARGUMENT', 'tenantId has invalid format', 'tenantId');
  }

  if (!isNonEmptyString(raw.requesterId)) {
    return fail('MISSING_FIELD', 'requesterId is required', 'requesterId');
  }
  if (!ID_PATTERN.test(raw.requesterId)) {
    return fail('INVALID_ARGUMENT', 'requesterId has invalid format', 'requesterId');
  }

  if (!isNonEmptyString(raw.title)) {
    return fail('MISSING_FIELD', 'title is required', 'title');
  }
  const title = raw.title.trim();
  if (title.length > TITLE_MAX) {
    return fail('FIELD_TOO_LONG', `title must be <= ${TITLE_MAX} chars`, 'title');
  }

  let description = '';
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== 'string') {
      return fail('INVALID_ARGUMENT', 'description must be a string', 'description');
    }
    description = raw.description.trim();
    if (description.length > DESCRIPTION_MAX) {
      return fail('FIELD_TOO_LONG', `description must be <= ${DESCRIPTION_MAX} chars`, 'description');
    }
  }

  let priority: DemandPriority = 'NORMAL';
  if (raw.priority !== undefined && raw.priority !== null) {
    if (typeof raw.priority !== 'string' || !PRIORITIES.includes(raw.priority as DemandPriority)) {
      return fail('INVALID_PRIORITY', `priority must be one of ${PRIORITIES.join(', ')}`, 'priority');
    }
    priority = raw.priority as DemandPriority;
  }

  let expectedDeliveryDate: string | null = null;
  if (raw.expectedDeliveryDate !== undefined && raw.expectedDeliveryDate !== null) {
    if (typeof raw.expectedDeliveryDate !== 'string' || !isValidDate(raw.expectedDeliveryDate)) {
      return fail('INVALID_DATE', 'expectedDeliveryDate must be YYYY-MM-DD', 'expectedDeliveryDate');
    }
    expectedDeliveryDate = raw.expectedDeliveryDate;
  }

  if (!isNonEmptyString(raw.idempotencyKey)) {
    return fail('MISSING_FIELD', 'idempotencyKey is required', 'idempotencyKey');
  }
  const idempotencyKey = raw.idempotencyKey.trim();
  if (idempotencyKey.length > IDEMPOTENCY_KEY_MAX) {
    return fail('FIELD_TOO_LONG', `idempotencyKey must be <= ${IDEMPOTENCY_KEY_MAX} chars`, 'idempotencyKey');
  }

  return {
    ok: true,
    replayed: false,
    value: {
      tenantId: raw.tenantId,
      requesterId: raw.requesterId,
      title,
      description,
      priority,
      expectedDeliveryDate,
      idempotencyKey,
    },
  };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

export function createDemandCreateDraftHandler(deps: HandlerDeps) {
  const clock = deps.clock ?? defaultClock;
  const idGenerator = deps.idGenerator ?? defaultIdGenerator;

  return async function handleCreateDraft(input: unknown): Promise<HandlerResult<DemandDraft>> {
    const validated = validate(input);
    if (!validated.ok) {
      return validated;
    }
    const data = validated.value;

    const existing = await deps.repo.findByIdempotencyKey(data.tenantId, data.idempotencyKey);
    if (existing !== null) {
      if (
        existing.requesterId !== data.requesterId ||
        existing.title !== data.title ||
        existing.description !== data.description ||
        existing.priority !== data.priority ||
        existing.expectedDeliveryDate !== data.expectedDeliveryDate
      ) {
        return fail(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used with different payload',
          'idempotencyKey',
        );
      }
      return { ok: true, value: existing, replayed: true };
    }

    const nowIso = clock.now().toISOString();
    const draft: DemandDraft = {
      id: idGenerator.next(),
      tenantId: data.tenantId,
      requesterId: data.requesterId,
      title: data.title,
      description: data.description,
      priority: data.priority,
      expectedDeliveryDate: data.expectedDeliveryDate,
      status: 'DRAFT',
      idempotencyKey: data.idempotencyKey,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const saved = await deps.repo.insert(draft);
    return { ok: true, value: saved, replayed: false };
  };
}

export class InMemoryDemandDraftRepo implements DemandDraftRepo {
  private readonly byKey = new Map<string, DemandDraft>();

  private static key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<DemandDraft | null> {
    const found = this.byKey.get(InMemoryDemandDraftRepo.key(tenantId, idempotencyKey));
    return found === undefined ? null : { ...found };
  }

  async insert(draft: DemandDraft): Promise<DemandDraft> {
    const key = InMemoryDemandDraftRepo.key(draft.tenantId, draft.idempotencyKey);
    const existing = this.byKey.get(key);
    if (existing !== undefined) {
      return { ...existing };
    }
    this.byKey.set(key, { ...draft });
    return { ...draft };
  }
}
