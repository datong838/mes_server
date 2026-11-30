import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'replayed';

export interface ReviseDraftRequest {
  legalEntityId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    name?: string;
    registrationNo?: string;
    countryCode?: string;
    status?: 'active' | 'inactive';
  };
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  legalEntityId: string;
  version: number;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface LegalEntityDraftRecord {
  legalEntityId: string;
  version: number;
  name: string;
  registrationNo: string;
  countryCode: string;
  status: 'active' | 'inactive';
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface LegalEntityRepo {
  findById(legalEntityId: string): Promise<LegalEntityDraftRecord | undefined>;
  save(record: LegalEntityDraftRecord): Promise<void>;
}

export interface IdempotencyRepo {
  find(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  legalEntityRepo: LegalEntityRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const REGISTRATION_NO_RE = /^[A-Za-z0-9-]{4,64}$/;
const NAME_MAX = 200;
const IDEMPOTENCY_KEY_MAX = 128;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function fingerprint(req: ReviseDraftRequest): string {
  const patch = req.patch;
  const normalized = {
    legalEntityId: req.legalEntityId,
    expectedVersion: req.expectedVersion,
    patch: {
      name: patch.name ?? null,
      registrationNo: patch.registrationNo ?? null,
      countryCode: patch.countryCode ?? null,
      status: patch.status ?? null,
    },
  };
  return JSON.stringify(normalized);
}

function validate(input: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (!isPlainObject(input)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const legalEntityId = input['legalEntityId'];
  if (!isNonEmptyString(legalEntityId, 64)) {
    return fail('INVALID_ARGUMENT', 'legalEntityId is required and must be a non-empty string (<=64)');
  }
  const idempotencyKey = input['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey, IDEMPOTENCY_KEY_MAX)) {
    return fail('INVALID_ARGUMENT', `idempotencyKey is required and must be a non-empty string (<=${IDEMPOTENCY_KEY_MAX})`);
  }
  const expectedVersion = input['expectedVersion'];
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    return fail('INVALID_ARGUMENT', 'expectedVersion must be a positive integer');
  }
  const rawPatch = input['patch'];
  if (!isPlainObject(rawPatch)) {
    return fail('INVALID_ARGUMENT', 'patch must be an object');
  }
  const patch: ReviseDraftRequest['patch'] = {};
  let fieldCount = 0;

  if (rawPatch['name'] !== undefined) {
    const name = rawPatch['name'];
    if (!isNonEmptyString(name, NAME_MAX)) {
      return fail('INVALID_ARGUMENT', `patch.name must be a non-empty string (<=${NAME_MAX})`);
    }
    patch.name = name.trim();
    fieldCount += 1;
  }
  if (rawPatch['registrationNo'] !== undefined) {
    const registrationNo = rawPatch['registrationNo'];
    if (typeof registrationNo !== 'string' || !REGISTRATION_NO_RE.test(registrationNo)) {
      return fail('INVALID_ARGUMENT', 'patch.registrationNo must match ^[A-Za-z0-9-]{4,64}$');
    }
    patch.registrationNo = registrationNo;
    fieldCount += 1;
  }
  if (rawPatch['countryCode'] !== undefined) {
    const countryCode = rawPatch['countryCode'];
    if (typeof countryCode !== 'string' || !COUNTRY_CODE_RE.test(countryCode)) {
      return fail('INVALID_ARGUMENT', 'patch.countryCode must be a 2-letter uppercase ISO code');
    }
    patch.countryCode = countryCode;
    fieldCount += 1;
  }
  if (rawPatch['status'] !== undefined) {
    const status = rawPatch['status'];
    if (status !== 'active' && status !== 'inactive') {
      return fail('INVALID_ARGUMENT', "patch.status must be 'active' or 'inactive'");
    }
    patch.status = status;
    fieldCount += 1;
  }
  if (fieldCount === 0) {
    return fail('INVALID_ARGUMENT', 'patch must contain at least one mutable field');
  }

  return {
    ok: true,
    value: {
      legalEntityId,
      idempotencyKey,
      expectedVersion,
      patch,
    },
  };
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return async function handler(input: unknown): Promise<HandlerResult> {
    const validated = validate(input);
    if (!('ok' in validated) || validated.ok !== true) {
      return validated as HandlerError;
    }
    const req = validated.value;
    const requestFingerprint = fingerprint(req);

    const existing = await deps.idempotencyRepo.find(req.idempotencyKey);
    if (existing) {
      if (existing.requestFingerprint !== requestFingerprint) {
        return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey was reused with a different payload');
      }
      return {
        ok: true,
        data: { ...existing.response, resultKind: 'replayed' },
      };
    }

    const current = await deps.legalEntityRepo.findById(req.legalEntityId);
    if (!current) {
      return fail('NOT_FOUND', `legal entity ${req.legalEntityId} not found`);
    }
    if (current.version !== req.expectedVersion) {
      return fail(
        'VERSION_CONFLICT',
        `expected version ${req.expectedVersion} but current version is ${current.version}`,
      );
    }

    const now = deps.clock.now();
    const revisedAt = now.toISOString();
    const nextVersion = current.version + 1;
    const updated: LegalEntityDraftRecord = {
      legalEntityId: current.legalEntityId,
      version: nextVersion,
      name: req.patch.name ?? current.name,
      registrationNo: req.patch.registrationNo ?? current.registrationNo,
      countryCode: req.patch.countryCode ?? current.countryCode,
      status: req.patch.status ?? current.status,
      updatedAt: revisedAt,
    };
    await deps.legalEntityRepo.save(updated);

    const response: ReviseDraftResponse = {
      receiptId: deps.idGenerator.next(),
      idempotencyKey: req.idempotencyKey,
      resultKind: 'revised',
      legalEntityId: updated.legalEntityId,
      version: updated.version,
      revisedAt,
    };
    await deps.idempotencyRepo.save({
      idempotencyKey: req.idempotencyKey,
      requestFingerprint,
      response,
    });

    return { ok: true, data: response };
  };
}

export function createInMemoryDeps(): HandlerDeps {
  const entities = new Map<string, LegalEntityDraftRecord>();
  const idempotency = new Map<string, IdempotencyRecord>();
  return {
    legalEntityRepo: {
      async findById(legalEntityId: string) {
        return entities.get(legalEntityId);
      },
      async save(record: LegalEntityDraftRecord) {
        entities.set(record.legalEntityId, record);
      },
    },
    idempotencyRepo: {
      async find(idempotencyKey: string) {
        return idempotency.get(idempotencyKey);
      },
      async save(record: IdempotencyRecord) {
        idempotency.set(record.idempotencyKey, record);
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: { next: () => randomUUID() },
  };
}

export const handler = createReviseDraftHandler(createInMemoryDeps());

export default handler;
