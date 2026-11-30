import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  expectedVersion: number;
  idempotencyKey: string;
  patch: {
    name?: string;
    description?: string;
    latitude?: number;
    longitude?: number;
    tags?: string[];
  };
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: HandlerErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface LocationDraftRecord {
  draftId: string;
  version: number;
  name: string;
  description: string;
  latitude: number;
  longitude: number;
  tags: string[];
}

export interface LocationDraftRepo {
  findById(draftId: string): Promise<LocationDraftRecord | null>;
  save(record: LocationDraftRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ReviseDraftResponse | null>;
  put(key: string, value: ReviseDraftResponse): Promise<void>;
}

export interface HandlerDeps {
  repo: LocationDraftRepo;
  idempotency: IdempotencyStore;
  newId?: () => string;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

function validatePatch(patch: unknown): HandlerError | ReviseDraftRequest['patch'] {
  if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }
  const raw = patch as Record<string, unknown>;
  const out: ReviseDraftRequest['patch'] = {};
  if (raw.name !== undefined) {
    if (!isNonEmptyString(raw.name)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.name must be a non-empty string' };
    }
    out.name = raw.name;
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.description must be a string' };
    }
    out.description = raw.description;
  }
  if (raw.latitude !== undefined) {
    if (!isFiniteNumber(raw.latitude) || raw.latitude < -90 || raw.latitude > 90) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.latitude out of range' };
    }
    out.latitude = raw.latitude;
  }
  if (raw.longitude !== undefined) {
    if (!isFiniteNumber(raw.longitude) || raw.longitude < -180 || raw.longitude > 180) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.longitude out of range' };
    }
    out.longitude = raw.longitude;
  }
  if (raw.tags !== undefined) {
    if (!isStringArray(raw.tags)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.tags must be string[]' };
    }
    out.tags = raw.tags.slice();
  }
  if (Object.keys(out).length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' };
  }
  return out;
}

function validateRequest(req: unknown): HandlerError | ReviseDraftRequest {
  if (req == null || typeof req !== 'object' || Array.isArray(req)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const raw = req as Record<string, unknown>;
  if (!isNonEmptyString(raw.draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isFiniteNumber(raw.expectedVersion) || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 1) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  const patch = validatePatch(raw.patch);
  if (isHandlerError(patch)) {
    return patch;
  }
  return {
    draftId: raw.draftId,
    expectedVersion: raw.expectedVersion,
    idempotencyKey: raw.idempotencyKey,
    patch,
  };
}

function applyPatch(record: LocationDraftRecord, patch: ReviseDraftRequest['patch']): LocationDraftRecord {
  return {
    draftId: record.draftId,
    version: record.version,
    name: patch.name ?? record.name,
    description: patch.description ?? record.description,
    latitude: patch.latitude ?? record.latitude,
    longitude: patch.longitude ?? record.longitude,
    tags: patch.tags ? patch.tags.slice() : record.tags.slice(),
  };
}

function isSameContent(a: LocationDraftRecord, b: LocationDraftRecord): boolean {
  return (
    a.name === b.name &&
    a.description === b.description &&
    a.latitude === b.latitude &&
    a.longitude === b.longitude &&
    a.tags.length === b.tags.length &&
    a.tags.every((tag, i) => tag === b.tags[i])
  );
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;

  return async function handler(req: unknown): Promise<HandlerResult> {
    const parsed = validateRequest(req);
    if (isHandlerError(parsed)) {
      return parsed;
    }

    const cached = await deps.idempotency.get(parsed.idempotencyKey);
    if (cached !== null) {
      if (cached.draftId !== parsed.draftId) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for another draft',
        };
      }
      return { ok: true, data: cached };
    }

    const existing = await deps.repo.findById(parsed.draftId);
    if (existing === null) {
      return { ok: false, code: 'NOT_FOUND', message: 'draft not found' };
    }
    if (existing.version !== parsed.expectedVersion) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: `expected version ${parsed.expectedVersion} but current is ${existing.version}`,
      };
    }

    const patched = applyPatch(existing, parsed.patch);
    const unchanged = isSameContent(existing, patched);
    const nextVersion = unchanged ? existing.version : existing.version + 1;
    const toSave: LocationDraftRecord = { ...patched, version: nextVersion };
    if (!unchanged) {
      await deps.repo.save(toSave);
    }

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: parsed.idempotencyKey,
      resultKind: unchanged ? 'unchanged' : 'revised',
      draftId: toSave.draftId,
      version: toSave.version,
    };
    await deps.idempotency.put(parsed.idempotencyKey, response);
    return { ok: true, data: response };
  };
}

export function createInMemoryDeps(seed: LocationDraftRecord[] = []): HandlerDeps {
  const store = new Map<string, LocationDraftRecord>();
  for (const record of seed) {
    store.set(record.draftId, { ...record, tags: record.tags.slice() });
  }
  const idem = new Map<string, ReviseDraftResponse>();
  return {
    repo: {
      async findById(draftId: string): Promise<LocationDraftRecord | null> {
        const found = store.get(draftId);
        return found ? { ...found, tags: found.tags.slice() } : null;
      },
      async save(record: LocationDraftRecord): Promise<void> {
        store.set(record.draftId, { ...record, tags: record.tags.slice() });
      },
    },
    idempotency: {
      async get(key: string): Promise<ReviseDraftResponse | null> {
        return idem.get(key) ?? null;
      },
      async put(key: string, value: ReviseDraftResponse): Promise<void> {
        idem.set(key, value);
      },
    },
  };
}
