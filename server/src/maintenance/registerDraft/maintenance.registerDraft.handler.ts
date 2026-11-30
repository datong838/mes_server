import { randomUUID } from 'node:crypto';

export type MaintenanceDraftStatus = 'DRAFT';

export interface MaintenanceDraftInput {
  readonly deviceId: string;
  readonly title: string;
  readonly description: string;
  readonly scheduledAt: string;
  readonly requestedBy: string;
  readonly idempotencyKey: string;
}

export interface MaintenanceDraftRecord {
  readonly id: string;
  readonly deviceId: string;
  readonly title: string;
  readonly description: string;
  readonly scheduledAt: string;
  readonly requestedBy: string;
  readonly status: MaintenanceDraftStatus;
  readonly idempotencyKey: string;
  readonly createdAt: string;
}

export interface MaintenanceDraftResponse {
  readonly ok: true;
  readonly draft: MaintenanceDraftRecord;
  readonly replayed: boolean;
}

export type MaintenanceErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_TIMESTAMP'
  | 'DUPLICATE_IDEMPOTENCY_KEY';

export interface MaintenanceErrorResponse {
  readonly ok: false;
  readonly code: MaintenanceErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, string>>;
}

export type MaintenanceDraftResult =
  | MaintenanceDraftResponse
  | MaintenanceErrorResponse;

export interface MaintenanceDraftRepo {
  findByIdempotencyKey(key: string): Promise<MaintenanceDraftRecord | undefined>;
  insert(record: MaintenanceDraftRecord): Promise<MaintenanceDraftRecord>;
}

export class InMemoryMaintenanceDraftRepo implements MaintenanceDraftRepo {
  private readonly byIdempotencyKey = new Map<string, MaintenanceDraftRecord>();

  async findByIdempotencyKey(
    key: string,
  ): Promise<MaintenanceDraftRecord | undefined> {
    return this.byIdempotencyKey.get(key);
  }

  async insert(record: MaintenanceDraftRecord): Promise<MaintenanceDraftRecord> {
    const existing = this.byIdempotencyKey.get(record.idempotencyKey);
    if (existing) {
      return existing;
    }
    this.byIdempotencyKey.set(record.idempotencyKey, record);
    return record;
  }
}

const ISO_8601_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

const MAX_TITLE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 4000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(
  code: MaintenanceErrorCode,
  message: string,
  details?: Readonly<Record<string, string>>,
): MaintenanceErrorResponse {
  return details === undefined
    ? { ok: false, code, message }
    : { ok: false, code, message, details };
}

function validateInput(raw: unknown):
  | { readonly ok: true; readonly value: MaintenanceDraftInput }
  | MaintenanceErrorResponse {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be a JSON object');
  }

  const body = raw as Record<string, unknown>;
  const missing: Record<string, string> = {};

  const requiredFields = [
    'deviceId',
    'title',
    'description',
    'scheduledAt',
    'requestedBy',
    'idempotencyKey',
  ] as const;

  for (const field of requiredFields) {
    if (!isNonEmptyString(body[field])) {
      missing[field] = 'required non-empty string';
    }
  }

  if (Object.keys(missing).length > 0) {
    return fail('MISSING_FIELD', 'missing or invalid required fields', missing);
  }

  const deviceId = (body['deviceId'] as string).trim();
  const title = (body['title'] as string).trim();
  const description = (body['description'] as string).trim();
  const scheduledAt = (body['scheduledAt'] as string).trim();
  const requestedBy = (body['requestedBy'] as string).trim();
  const idempotencyKey = (body['idempotencyKey'] as string).trim();

  if (title.length > MAX_TITLE_LENGTH) {
    return fail('INVALID_ARGUMENT', 'title exceeds max length', {
      title: `max ${MAX_TITLE_LENGTH} characters`,
    });
  }

  if (description.length > MAX_DESCRIPTION_LENGTH) {
    return fail('INVALID_ARGUMENT', 'description exceeds max length', {
      description: `max ${MAX_DESCRIPTION_LENGTH} characters`,
    });
  }

  if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey exceeds max length', {
      idempotencyKey: `max ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    });
  }

  if (!ISO_8601_PATTERN.test(scheduledAt) || Number.isNaN(Date.parse(scheduledAt))) {
    return fail('INVALID_TIMESTAMP', 'scheduledAt must be an ISO-8601 timestamp', {
      scheduledAt: 'expected ISO-8601, e.g. 2025-01-01T00:00:00.000Z',
    });
  }

  return {
    ok: true,
    value: {
      deviceId,
      title,
      description,
      scheduledAt,
      requestedBy,
      idempotencyKey,
    },
  };
}

export interface MaintenanceDraftDeps {
  readonly repo: MaintenanceDraftRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export async function registerDraft(
  raw: unknown,
  deps: MaintenanceDraftDeps,
): Promise<MaintenanceDraftResult> {
  const validated = validateInput(raw);
  if ('ok' in validated && validated.ok === false) {
    return validated;
  }
  if (!('ok' in validated) || validated.ok !== true) {
    return fail('INVALID_ARGUMENT', 'unexpected validation state');
  }

  const input = validated.value;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  const existing = await deps.repo.findByIdempotencyKey(input.idempotencyKey);
  if (existing) {
    return { ok: true, draft: existing, replayed: true };
  }

  const record: MaintenanceDraftRecord = {
    id: newId(),
    deviceId: input.deviceId,
    title: input.title,
    description: input.description,
    scheduledAt: input.scheduledAt,
    requestedBy: input.requestedBy,
    status: 'DRAFT',
    idempotencyKey: input.idempotencyKey,
    createdAt: now().toISOString(),
  };

  const inserted = await deps.repo.insert(record);
  return { ok: true, draft: inserted, replayed: inserted.id !== record.id };
}

export function createRegisterDraftHandler(deps: MaintenanceDraftDeps) {
  return async function handler(raw: unknown): Promise<MaintenanceDraftResult> {
    return registerDraft(raw, deps);
  };
}
