import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'replayed';

export interface ReviseDraftRequest {
  /** 站点草稿标识 */
  draftId: string;
  /** 幂等键，客户端生成，重复提交返回同一回执 */
  idempotencyKey: string;
  /** 修订后的站点名称 */
  name?: string;
  /** 修订后的站点域名 */
  domain?: string;
  /** 修订后的站点描述 */
  description?: string;
  /** 修订后的站点状态 */
  status?: 'draft' | 'published' | 'archived';
  /** 期望的当前版本号，用于乐观并发控制 */
  expectedVersion: number;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ErrorResponse {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface SuccessResponse {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResponse = SuccessResponse | ErrorResponse;

export interface DraftRecord {
  draftId: string;
  name: string;
  domain: string;
  description: string;
  status: 'draft' | 'published' | 'archived';
  version: number;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | undefined>;
  save(record: DraftRecord): Promise<void>;
}

export interface IdempotencyRepo {
  find(key: string): Promise<IdempotencyRecord | undefined>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const VALID_STATUS: ReadonlyArray<DraftRecord['status']> = ['draft', 'published', 'archived'];

function fail(code: ErrorCode, message: string): ErrorResponse {
  return { ok: false, code, message };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isDraftStatus(value: unknown): value is DraftRecord['status'] {
  return typeof value === 'string' && (VALID_STATUS as ReadonlyArray<string>).includes(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fingerprintOf(req: ReviseDraftRequest): string {
  const parts: string[] = [
    req.draftId,
    String(req.expectedVersion),
    req.name === undefined ? '\u0000' : req.name,
    req.domain === undefined ? '\u0000' : req.domain,
    req.description === undefined ? '\u0000' : req.description,
    req.status === undefined ? '\u0000' : req.status,
  ];
  return parts.join('\u0001');
}

function validate(input: unknown): ReviseDraftRequest | ErrorResponse {
  if (!isPlainObject(input)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const draftId = input['draftId'];
  if (!isNonEmptyString(draftId)) {
    return fail('INVALID_ARGUMENT', 'draftId is required and must be a non-empty string');
  }
  const idempotencyKey = input['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required and must be a non-empty string');
  }
  const expectedVersion = input['expectedVersion'];
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return fail('INVALID_ARGUMENT', 'expectedVersion must be a non-negative integer');
  }
  const name = input['name'];
  if (!isOptionalString(name)) {
    return fail('INVALID_ARGUMENT', 'name must be a string when provided');
  }
  const domain = input['domain'];
  if (!isOptionalString(domain)) {
    return fail('INVALID_ARGUMENT', 'domain must be a string when provided');
  }
  const description = input['description'];
  if (!isOptionalString(description)) {
    return fail('INVALID_ARGUMENT', 'description must be a string when provided');
  }
  const status = input['status'];
  if (status !== undefined && !isDraftStatus(status)) {
    return fail('INVALID_ARGUMENT', 'status must be one of draft|published|archived');
  }

  const validated: ReviseDraftRequest = {
    draftId,
    idempotencyKey,
    expectedVersion,
  };
  if (name !== undefined) {
    validated.name = name;
  }
  if (domain !== undefined) {
    validated.domain = domain;
  }
  if (description !== undefined) {
    validated.description = description;
  }
  if (status !== undefined) {
    validated.status = status;
  }
  return validated;
}

function isErrorResponse(value: ReviseDraftRequest | ErrorResponse): value is ErrorResponse {
  return (value as { ok?: unknown }).ok === false;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return async function reviseDraftHandler(input: unknown): Promise<HandlerResponse> {
    const validated = validate(input);
    if (isErrorResponse(validated)) {
      return validated;
    }
    const req = validated;
    const fingerprint = fingerprintOf(req);

    try {
      const existing = await deps.idempotencyRepo.find(req.idempotencyKey);
      if (existing !== undefined) {
        if (existing.requestFingerprint !== fingerprint) {
          return fail(
            'IDEMPOTENCY_CONFLICT',
            'idempotencyKey was already used with a different request payload',
          );
        }
        const replayed: ReviseDraftResponse = {
          ...existing.response,
          resultKind: 'replayed',
        };
        return { ok: true, data: replayed };
      }

      const draft = await deps.draftRepo.findById(req.draftId);
      if (draft === undefined) {
        return fail('DRAFT_NOT_FOUND', `draft ${req.draftId} not found`);
      }
      if (draft.version !== req.expectedVersion) {
        return fail(
          'VERSION_CONFLICT',
          `expected version ${req.expectedVersion} but current version is ${draft.version}`,
        );
      }

      const now = deps.clock.now();
      const updatedAt = now.toISOString();
      const nextVersion = draft.version + 1;

      const updated: DraftRecord = {
        draftId: draft.draftId,
        name: req.name !== undefined ? req.name : draft.name,
        domain: req.domain !== undefined ? req.domain : draft.domain,
        description: req.description !== undefined ? req.description : draft.description,
        status: req.status !== undefined ? req.status : draft.status,
        version: nextVersion,
        updatedAt,
      };
      await deps.draftRepo.save(updated);

      const response: ReviseDraftResponse = {
        receiptId: deps.idGenerator.next(),
        idempotencyKey: req.idempotencyKey,
        resultKind: 'revised',
        draftId: updated.draftId,
        version: updated.version,
        updatedAt: updated.updatedAt,
      };

      await deps.idempotencyRepo.save({
        idempotencyKey: req.idempotencyKey,
        requestFingerprint: fingerprint,
        response,
      });

      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export function createInMemoryDeps(seedDrafts: DraftRecord[] = []): HandlerDeps {
  const drafts = new Map<string, DraftRecord>();
  for (const draft of seedDrafts) {
    drafts.set(draft.draftId, { ...draft });
  }
  const idempotency = new Map<string, IdempotencyRecord>();

  const draftRepo: DraftRepo = {
    async findById(draftId: string): Promise<DraftRecord | undefined> {
      const found = drafts.get(draftId);
      return found === undefined ? undefined : { ...found };
    },
    async save(record: DraftRecord): Promise<void> {
      drafts.set(record.draftId, { ...record });
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async find(key: string): Promise<IdempotencyRecord | undefined> {
      const found = idempotency.get(key);
      if (found === undefined) {
        return undefined;
      }
      return {
        idempotencyKey: found.idempotencyKey,
        requestFingerprint: found.requestFingerprint,
        response: { ...found.response },
      };
    },
    async save(record: IdempotencyRecord): Promise<void> {
      idempotency.set(record.idempotencyKey, {
        idempotencyKey: record.idempotencyKey,
        requestFingerprint: record.requestFingerprint,
        response: { ...record.response },
      });
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date();
    },
  };

  const idGenerator: IdGenerator = {
    next(): string {
      return randomUUID();
    },
  };

  return { draftRepo, idempotencyRepo, clock, idGenerator };
}

export const handler = createReviseDraftHandler(createInMemoryDeps());
