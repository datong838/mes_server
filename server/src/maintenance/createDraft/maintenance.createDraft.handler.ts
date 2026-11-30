import { randomUUID } from 'node:crypto';

export type MaintenanceDraftStatus = 'draft';

export interface MaintenanceDraft {
  id: string;
  tenantId: string;
  assetId: string;
  title: string;
  description: string;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  scheduledAt: string | null;
  status: MaintenanceDraftStatus;
  createdBy: string;
  createdAt: string;
  idempotencyKey: string;
}

export interface CreateDraftInput {
  tenantId: string;
  assetId: string;
  title: string;
  description?: string;
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  scheduledAt?: string | null;
  createdBy: string;
  idempotencyKey: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_PRIORITY'
  | 'INVALID_SCHEDULED_AT'
  | 'DUPLICATE_REQUEST';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  field?: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface DraftRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<MaintenanceDraft | null>;
  insert(draft: MaintenanceDraft): Promise<MaintenanceDraft>;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly byKey = new Map<string, MaintenanceDraft>();

  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<MaintenanceDraft | null> {
    return this.byKey.get(this.key(tenantId, idempotencyKey)) ?? null;
  }

  async insert(draft: MaintenanceDraft): Promise<MaintenanceDraft> {
    const k = this.key(draft.tenantId, draft.idempotencyKey);
    const existing = this.byKey.get(k);
    if (existing) {
      return existing;
    }
    this.byKey.set(k, draft);
    return draft;
  }
}

const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
type Priority = (typeof PRIORITIES)[number];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPriority(v: unknown): v is Priority {
  return typeof v === 'string' && (PRIORITIES as readonly string[]).includes(v);
}

function validate(input: unknown): HandlerResult<CreateDraftInput> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'input must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  const required: Array<keyof CreateDraftInput> = ['tenantId', 'assetId', 'title', 'createdBy', 'idempotencyKey'];
  for (const field of required) {
    if (!isNonEmptyString(raw[field])) {
      return {
        ok: false,
        error: { code: 'MISSING_FIELD', message: `field '${field}' is required and must be a non-empty string`, field },
      };
    }
  }

  if (raw.description !== undefined && typeof raw.description !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: "field 'description' must be a string", field: 'description' } };
  }

  let priority: Priority = 'normal';
  if (raw.priority !== undefined) {
    if (!isPriority(raw.priority)) {
      return {
        ok: false,
        error: { code: 'INVALID_PRIORITY', message: `field 'priority' must be one of ${PRIORITIES.join(', ')}`, field: 'priority' },
      };
    }
    priority = raw.priority;
  }

  let scheduledAt: string | null = null;
  if (raw.scheduledAt !== undefined && raw.scheduledAt !== null) {
    if (typeof raw.scheduledAt !== 'string' || Number.isNaN(Date.parse(raw.scheduledAt))) {
      return {
        ok: false,
        error: { code: 'INVALID_SCHEDULED_AT', message: "field 'scheduledAt' must be an ISO date string or null", field: 'scheduledAt' },
      };
    }
    scheduledAt = new Date(raw.scheduledAt).toISOString();
  }

  return {
    ok: true,
    data: {
      tenantId: raw.tenantId as string,
      assetId: raw.assetId as string,
      title: (raw.title as string).trim(),
      description: typeof raw.description === 'string' ? raw.description : '',
      priority,
      scheduledAt,
      createdBy: raw.createdBy as string,
      idempotencyKey: raw.idempotencyKey as string,
    },
  };
}

export interface CreateDraftDeps {
  repo: DraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function createDraft(input: unknown, deps: CreateDraftDeps): Promise<HandlerResult<MaintenanceDraft>> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }
  const data = validated.data;

  const existing = await deps.repo.findByIdempotencyKey(data.tenantId, data.idempotencyKey);
  if (existing) {
    return { ok: true, data: existing };
  }

  const now = deps.now ? deps.now() : new Date();
  const newId = deps.newId ?? (() => randomUUID());

  const draft: MaintenanceDraft = {
    id: newId(),
    tenantId: data.tenantId,
    assetId: data.assetId,
    title: data.title,
    description: data.description ?? '',
    priority: data.priority ?? 'normal',
    scheduledAt: data.scheduledAt ?? null,
    status: 'draft',
    createdBy: data.createdBy,
    createdAt: now.toISOString(),
    idempotencyKey: data.idempotencyKey,
  };

  const inserted = await deps.repo.insert(draft);
  return { ok: true, data: inserted };
}

export default createDraft;
