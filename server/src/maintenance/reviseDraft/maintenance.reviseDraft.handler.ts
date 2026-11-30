import { randomUUID } from 'node:crypto';

/**
 * maintenance.reviseDraft
 *
 * Revise an existing maintenance draft (draft revision).
 * Layered inside this file: handler (validation + orchestration),
 * service (business rules), repo (data access).
 */

export type MaintenanceDraftStatus = 'draft' | 'submitted' | 'approved' | 'rejected';

export interface MaintenanceDraftRecord {
  id: string;
  tenantId: string;
  title: string;
  description: string;
  status: MaintenanceDraftStatus;
  revision: number;
  updatedAt: string;
}

export interface ReviseDraftRequest {
  tenantId: string;
  draftId: string;
  expectedRevision: number;
  title?: string;
  description?: string;
}

export interface ReviseDraftResponse {
  draft: MaintenanceDraftRecord;
}

export type MaintenanceErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INVALID_STATE';

export interface MaintenanceError {
  code: MaintenanceErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: MaintenanceError };

export function isMaintenanceError<T>(v: T | MaintenanceError): v is MaintenanceError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

/* ------------------------------------------------------------------ */
/* repo layer                                                          */
/* ------------------------------------------------------------------ */

export interface DraftRepo {
  findById(tenantId: string, draftId: string): Promise<MaintenanceDraftRecord | null>;
  save(record: MaintenanceDraftRecord): Promise<MaintenanceDraftRecord>;
}

export function createInMemoryDraftRepo(
  seed: MaintenanceDraftRecord[] = [],
): DraftRepo {
  const store = new Map<string, MaintenanceDraftRecord>();
  for (const rec of seed) {
    store.set(`${rec.tenantId}::${rec.id}`, { ...rec });
  }
  return {
    async findById(tenantId: string, draftId: string): Promise<MaintenanceDraftRecord | null> {
      const found = store.get(`${tenantId}::${draftId}`);
      return found ? { ...found } : null;
    },
    async save(record: MaintenanceDraftRecord): Promise<MaintenanceDraftRecord> {
      const copy = { ...record };
      store.set(`${copy.tenantId}::${copy.id}`, copy);
      return { ...copy };
    },
  };
}

/* ------------------------------------------------------------------ */
/* service layer                                                       */
/* ------------------------------------------------------------------ */

export interface ReviseDraftDeps {
  repo: DraftRepo;
  now?: () => Date;
}

export async function reviseDraftService(
  req: ReviseDraftRequest,
  deps: ReviseDraftDeps,
): Promise<HandlerResult<ReviseDraftResponse>> {
  const now = deps.now ?? (() => new Date());

  const existing = await deps.repo.findById(req.tenantId, req.draftId);
  if (existing === null) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `draft ${req.draftId} not found`,
        details: { draftId: req.draftId },
      },
    };
  }

  if (existing.status !== 'draft') {
    return {
      ok: false,
      error: {
        code: 'INVALID_STATE',
        message: `draft ${req.draftId} is not editable in status ${existing.status}`,
        details: { status: existing.status },
      },
    };
  }

  if (existing.revision !== req.expectedRevision) {
    return {
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'revision mismatch',
        details: { expected: req.expectedRevision, actual: existing.revision },
      },
    };
  }

  const nextTitle = req.title !== undefined ? req.title : existing.title;
  const nextDescription =
    req.description !== undefined ? req.description : existing.description;

  const updated: MaintenanceDraftRecord = {
    ...existing,
    title: nextTitle,
    description: nextDescription,
    revision: existing.revision + 1,
    updatedAt: now().toISOString(),
  };

  const saved = await deps.repo.save(updated);
  return { ok: true, value: { draft: saved } };
}

/* ------------------------------------------------------------------ */
/* handler layer                                                       */
/* ------------------------------------------------------------------ */

export interface ReviseDraftHandlerDeps {
  repo: DraftRepo;
  now?: () => Date;
  newId?: () => string;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ReviseDraftRequest> {
  if (input === null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }

  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' },
    };
  }
  if (!isNonEmptyString(raw.draftId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' },
    };
  }
  if (typeof raw.expectedRevision !== 'number' || !Number.isInteger(raw.expectedRevision) || raw.expectedRevision < 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'expectedRevision must be a non-negative integer',
      },
    };
  }
  if (raw.title !== undefined && !isNonEmptyString(raw.title)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'title must be a non-empty string when provided' },
    };
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'description must be a string when provided' },
    };
  }
  if (raw.title === undefined && raw.description === undefined) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'at least one of title or description must be provided',
      },
    };
  }

  const req: ReviseDraftRequest = {
    tenantId: raw.tenantId,
    draftId: raw.draftId,
    expectedRevision: raw.expectedRevision,
  };
  if (raw.title !== undefined) {
    req.title = raw.title as string;
  }
  if (raw.description !== undefined) {
    req.description = raw.description as string;
  }
  return { ok: true, value: req };
}

export async function reviseDraftHandler(
  input: unknown,
  deps: ReviseDraftHandlerDeps,
): Promise<HandlerResult<ReviseDraftResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }

  const newId = deps.newId ?? randomUUID;
  void newId;

  return reviseDraftService(validated.value, {
    repo: deps.repo,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  });
}
