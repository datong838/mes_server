import { randomUUID } from 'node:crypto';

export type OperationTypeStatus = 'draft' | 'published' | 'archived';

export interface OperationTypeDraftRecord {
  id: string;
  code: string;
  name: string;
  description: string;
  status: OperationTypeStatus;
  revision: number;
  updatedAt: string;
}

export interface ReviseDraftRequest {
  id: string;
  expectedRevision: number;
  patch: {
    name?: string;
    description?: string;
  };
  idempotencyKey?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revised' | 'replayed';
  record: OperationTypeDraftRecord;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'NOT_EDITABLE'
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

export interface OperationTypeRepo {
  findById(id: string): OperationTypeDraftRecord | undefined;
  save(record: OperationTypeDraftRecord): void;
  findReceiptByKey(idempotencyKey: string): ReviseDraftResponse | undefined;
  saveReceipt(idempotencyKey: string, response: ReviseDraftResponse): void;
}

export function createInMemoryOperationTypeRepo(
  seed: OperationTypeDraftRecord[] = [],
): OperationTypeRepo {
  const records = new Map<string, OperationTypeDraftRecord>();
  for (const record of seed) {
    records.set(record.id, { ...record });
  }
  const receipts = new Map<string, ReviseDraftResponse>();
  return {
    findById(id: string): OperationTypeDraftRecord | undefined {
      const found = records.get(id);
      return found ? { ...found } : undefined;
    },
    save(record: OperationTypeDraftRecord): void {
      records.set(record.id, { ...record });
    },
    findReceiptByKey(idempotencyKey: string): ReviseDraftResponse | undefined {
      const found = receipts.get(idempotencyKey);
      return found ? { ...found, record: { ...found.record } } : undefined;
    },
    saveReceipt(idempotencyKey: string, response: ReviseDraftResponse): void {
      receipts.set(idempotencyKey, { ...response, record: { ...response.record } });
    },
  };
}

const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 512;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function validateRequest(raw: unknown): ReviseDraftRequest | HandlerError {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const { id, expectedRevision, patch, idempotencyKey } = raw;
  if (typeof id !== 'string' || id.trim().length === 0) {
    return fail('INVALID_ARGUMENT', 'id must be a non-empty string');
  }
  if (
    typeof expectedRevision !== 'number' ||
    !Number.isInteger(expectedRevision) ||
    expectedRevision < 0
  ) {
    return fail('INVALID_ARGUMENT', 'expectedRevision must be a non-negative integer');
  }
  if (!isPlainObject(patch)) {
    return fail('INVALID_ARGUMENT', 'patch must be an object');
  }
  const patchKeys = Object.keys(patch);
  if (patchKeys.length === 0) {
    return fail('INVALID_ARGUMENT', 'patch must contain at least one field');
  }
  for (const key of patchKeys) {
    if (key !== 'name' && key !== 'description') {
      return fail('INVALID_ARGUMENT', `patch contains unsupported field: ${key}`);
    }
  }
  if (patch.name !== undefined) {
    if (typeof patch.name !== 'string') {
      return fail('INVALID_ARGUMENT', 'patch.name must be a string');
    }
    const trimmed = patch.name.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_NAME_LENGTH) {
      return fail(
        'INVALID_ARGUMENT',
        `patch.name length must be between 1 and ${MAX_NAME_LENGTH}`,
      );
    }
  }
  if (patch.description !== undefined) {
    if (typeof patch.description !== 'string') {
      return fail('INVALID_ARGUMENT', 'patch.description must be a string');
    }
    if (patch.description.length > MAX_DESCRIPTION_LENGTH) {
      return fail(
        'INVALID_ARGUMENT',
        `patch.description length must be at most ${MAX_DESCRIPTION_LENGTH}`,
      );
    }
  }
  if (idempotencyKey !== undefined) {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
      return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string');
    }
  }
  const normalizedPatch: ReviseDraftRequest['patch'] = {};
  if (patch.name !== undefined) {
    normalizedPatch.name = (patch.name as string).trim();
  }
  if (patch.description !== undefined) {
    normalizedPatch.description = patch.description as string;
  }
  return {
    id: id.trim(),
    expectedRevision,
    patch: normalizedPatch,
    idempotencyKey:
      typeof idempotencyKey === 'string' ? idempotencyKey.trim() : undefined,
  };
}

export interface HandlerDeps {
  repo: OperationTypeRepo;
  now?: () => Date;
  newId?: () => string;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return function reviseDraft(raw: unknown): HandlerResult {
    const parsed = validateRequest(raw);
    if ('ok' in parsed) {
      return parsed;
    }
    const request = parsed;

    if (request.idempotencyKey !== undefined) {
      const existing = deps.repo.findReceiptByKey(request.idempotencyKey);
      if (existing) {
        return {
          ok: true,
          data: {
            ...existing,
            resultKind: 'replayed',
            record: { ...existing.record },
          },
        };
      }
    }

    const current = deps.repo.findById(request.id);
    if (!current) {
      return fail('NOT_FOUND', `operationType draft not found: ${request.id}`);
    }
    if (current.status !== 'draft') {
      return fail(
        'NOT_EDITABLE',
        `operationType draft is not editable in status: ${current.status}`,
      );
    }
    if (current.revision !== request.expectedRevision) {
      return fail(
        'REVISION_CONFLICT',
        `expected revision ${request.expectedRevision} but current is ${current.revision}`,
      );
    }

    const updated: OperationTypeDraftRecord = {
      ...current,
      name: request.patch.name ?? current.name,
      description: request.patch.description ?? current.description,
      revision: current.revision + 1,
      updatedAt: now().toISOString(),
    };
    deps.repo.save(updated);

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: request.idempotencyKey ?? newId(),
      resultKind: 'revised',
      record: { ...updated },
    };
    if (request.idempotencyKey !== undefined) {
      deps.repo.saveReceipt(request.idempotencyKey, response);
    }
    return { ok: true, data: response };
  };
}

export const handler = createReviseDraftHandler({
  repo: createInMemoryOperationTypeRepo(),
});

export default handler;
