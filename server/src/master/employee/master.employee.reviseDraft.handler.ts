import { randomUUID } from 'node:crypto';

export interface ReviseDraftRequest {
  employeeId: string;
  draftId: string;
  expectedVersion: number;
  patch: {
    name?: string;
    email?: string;
    phone?: string;
    departmentId?: string;
    title?: string;
  };
  idempotencyKey?: string;
}

export interface ReviseDraftResponse {
  ok: true;
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revised';
  employeeId: string;
  draftId: string;
  version: number;
}

export interface HandlerError {
  ok: false;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult = ReviseDraftResponse | HandlerError;

export interface EmployeeDraftRecord {
  employeeId: string;
  draftId: string;
  version: number;
  name: string;
  email: string;
  phone: string;
  departmentId: string;
  title: string;
}

export interface ReviseDraftRepo {
  findDraft(employeeId: string, draftId: string): Promise<EmployeeDraftRecord | null>;
  saveDraft(record: EmployeeDraftRecord): Promise<void>;
}

export interface ReviseDraftDeps {
  repo: ReviseDraftRepo;
  newId?: () => string;
  now?: () => Date;
}

export interface ReviseDraftInput {
  employeeId: string;
  draftId: string;
  expectedVersion: number;
  patch: {
    name?: string;
    email?: string;
    phone?: string;
    departmentId?: string;
    title?: string;
  };
  idempotencyKey: string;
}

export type ValidateResult = HandlerResult | ReviseDraftInput;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[0-9+\-\s]{5,20}$/;

function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(req: unknown): ValidateResult {
  if (req == null || typeof req !== 'object') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const body = req as Record<string, unknown>;

  if (!isNonEmptyString(body.employeeId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'employeeId is required' };
  }
  if (!isNonEmptyString(body.draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (typeof body.expectedVersion !== 'number' || !Number.isInteger(body.expectedVersion) || body.expectedVersion < 1) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' };
  }
  if (body.patch == null || typeof body.patch !== 'object' || Array.isArray(body.patch)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }

  const rawPatch = body.patch as Record<string, unknown>;
  const patch: ReviseDraftInput['patch'] = {};

  if (rawPatch.name !== undefined) {
    if (!isNonEmptyString(rawPatch.name)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.name must be a non-empty string' };
    }
    patch.name = rawPatch.name.trim();
  }
  if (rawPatch.email !== undefined) {
    if (!isNonEmptyString(rawPatch.email) || !EMAIL_RE.test(rawPatch.email.trim())) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.email is invalid' };
    }
    patch.email = rawPatch.email.trim();
  }
  if (rawPatch.phone !== undefined) {
    if (!isNonEmptyString(rawPatch.phone) || !PHONE_RE.test(rawPatch.phone.trim())) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.phone is invalid' };
    }
    patch.phone = rawPatch.phone.trim();
  }
  if (rawPatch.departmentId !== undefined) {
    if (!isNonEmptyString(rawPatch.departmentId)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.departmentId must be a non-empty string' };
    }
    patch.departmentId = rawPatch.departmentId.trim();
  }
  if (rawPatch.title !== undefined) {
    if (!isNonEmptyString(rawPatch.title)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.title must be a non-empty string' };
    }
    patch.title = rawPatch.title.trim();
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' };
  }

  let idempotencyKey: string;
  if (body.idempotencyKey === undefined) {
    idempotencyKey = '';
  } else if (isNonEmptyString(body.idempotencyKey)) {
    idempotencyKey = body.idempotencyKey.trim();
  } else {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string' };
  }

  return {
    employeeId: body.employeeId.trim(),
    draftId: body.draftId.trim(),
    expectedVersion: body.expectedVersion,
    patch,
    idempotencyKey,
  };
}

export function createReviseDraftHandler(deps: ReviseDraftDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());
  const processed = new Map<string, ReviseDraftResponse>();

  return async function handler(req: unknown): Promise<HandlerResult> {
    const validated = validate(req);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerError;
    }
    const input = validated as ReviseDraftInput;

    const idempotencyKey = input.idempotencyKey.length > 0 ? input.idempotencyKey : newId();
    const cacheKey = `${input.employeeId}::${input.draftId}::${idempotencyKey}`;
    const cached = processed.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const existing = await deps.repo.findDraft(input.employeeId, input.draftId);
    if (existing === null) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        message: `draft ${input.draftId} not found for employee ${input.employeeId}`,
      };
    }

    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: 'expectedVersion does not match current draft version',
        details: { currentVersion: existing.version, expectedVersion: input.expectedVersion },
      };
    }

    const updated: EmployeeDraftRecord = {
      employeeId: existing.employeeId,
      draftId: existing.draftId,
      version: existing.version + 1,
      name: input.patch.name ?? existing.name,
      email: input.patch.email ?? existing.email,
      phone: input.patch.phone ?? existing.phone,
      departmentId: input.patch.departmentId ?? existing.departmentId,
      title: input.patch.title ?? existing.title,
    };

    await deps.repo.saveDraft(updated);

    const response: ReviseDraftResponse = {
      ok: true,
      receiptId: newId(),
      idempotencyKey,
      resultKind: 'revised',
      employeeId: updated.employeeId,
      draftId: updated.draftId,
      version: updated.version,
    };

    processed.set(cacheKey, response);
    void now();
    return response;
  };
}

export function createInMemoryReviseDraftRepo(seed: EmployeeDraftRecord[] = []): ReviseDraftRepo {
  const store = new Map<string, EmployeeDraftRecord>();
  for (const record of seed) {
    store.set(`${record.employeeId}::${record.draftId}`, { ...record });
  }
  return {
    async findDraft(employeeId: string, draftId: string): Promise<EmployeeDraftRecord | null> {
      const found = store.get(`${employeeId}::${draftId}`);
      return found === undefined ? null : { ...found };
    },
    async saveDraft(record: EmployeeDraftRecord): Promise<void> {
      store.set(`${record.employeeId}::${record.draftId}`, { ...record });
    },
  };
}

export function isReviseDraftError<T>(v: T | HandlerError): v is HandlerError {
  return isHandlerError(v);
}
