import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'replayed';

export interface ReviseDraftRequest {
  draftId: string;
  baseRevision: number;
  title?: string;
  content?: string;
  idempotencyKey: string;
  actorId: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export type HandlerResult = { ok: true; value: ReviseDraftResponse } | HandlerError;

export interface DraftRecord {
  draftId: string;
  revision: number;
  title: string;
  content: string;
  updatedAt: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | undefined>;
  save(record: DraftRecord): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined>;
  save(record: ReceiptRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  drafts: DraftRepo;
  receipts: ReceiptRepo;
  clock: Clock;
  ids: IdGenerator;
}

export const defaultDeps: HandlerDeps = {
  drafts: createInMemoryDraftRepo(),
  receipts: createInMemoryReceiptRepo(),
  clock: { now: () => new Date() },
  ids: { next: () => randomUUID() },
};

export function createInMemoryDraftRepo(): DraftRepo {
  const store = new Map<string, DraftRecord>();
  return {
    async findById(draftId: string): Promise<DraftRecord | undefined> {
      const found = store.get(draftId);
      return found === undefined ? undefined : { ...found };
    },
    async save(record: DraftRecord): Promise<void> {
      store.set(record.draftId, { ...record });
    },
  };
}

export function createInMemoryReceiptRepo(): ReceiptRepo {
  const store = new Map<string, ReceiptRecord>();
  return {
    async findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined> {
      const found = store.get(key);
      return found === undefined ? undefined : { ...found, response: { ...found.response } };
    },
    async save(record: ReceiptRecord): Promise<void> {
      store.set(record.idempotencyKey, { ...record, response: { ...record.response } });
    },
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function fingerprint(req: ReviseDraftRequest): string {
  return JSON.stringify([
    req.draftId,
    req.baseRevision,
    req.title ?? null,
    req.content ?? null,
    req.actorId,
  ]);
}

function validate(input: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (typeof input !== 'object' || input === null) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw['draftId'])) {
    return fail('INVALID_ARGUMENT', 'draftId is required and must be a non-empty string');
  }
  if (!isNonNegativeInteger(raw['baseRevision'])) {
    return fail('INVALID_ARGUMENT', 'baseRevision is required and must be a non-negative integer');
  }
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required and must be a non-empty string');
  }
  if (!isNonEmptyString(raw['actorId'])) {
    return fail('INVALID_ARGUMENT', 'actorId is required and must be a non-empty string');
  }
  const title = raw['title'];
  if (title !== undefined && typeof title !== 'string') {
    return fail('INVALID_ARGUMENT', 'title must be a string when provided');
  }
  const content = raw['content'];
  if (content !== undefined && typeof content !== 'string') {
    return fail('INVALID_ARGUMENT', 'content must be a string when provided');
  }
  if (title === undefined && content === undefined) {
    return fail('INVALID_ARGUMENT', 'at least one of title or content must be provided');
  }
  return {
    ok: true,
    value: {
      draftId: raw['draftId'],
      baseRevision: raw['baseRevision'],
      idempotencyKey: raw['idempotencyKey'],
      actorId: raw['actorId'],
      ...(title === undefined ? {} : { title }),
      ...(content === undefined ? {} : { content }),
    },
  };
}

export async function handler(
  input: unknown,
  deps: HandlerDeps = defaultDeps,
): Promise<HandlerResult> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const requestFingerprint = fingerprint(req);

  const existingReceipt = await deps.receipts.findByIdempotencyKey(req.idempotencyKey);
  if (existingReceipt !== undefined) {
    if (existingReceipt.requestFingerprint !== requestFingerprint) {
      return fail(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey was already used with a different request payload',
      );
    }
    return {
      ok: true,
      value: { ...existingReceipt.response, resultKind: 'replayed' },
    };
  }

  const draft = await deps.drafts.findById(req.draftId);
  if (draft === undefined) {
    return fail('DRAFT_NOT_FOUND', `draft ${req.draftId} does not exist`);
  }
  if (draft.revision !== req.baseRevision) {
    return fail(
      'REVISION_CONFLICT',
      `baseRevision ${req.baseRevision} does not match current revision ${draft.revision}`,
    );
  }

  const updatedAt = deps.clock.now().toISOString();
  const nextRevision = draft.revision + 1;
  const updated: DraftRecord = {
    draftId: draft.draftId,
    revision: nextRevision,
    title: req.title === undefined ? draft.title : req.title,
    content: req.content === undefined ? draft.content : req.content,
    updatedAt,
  };
  await deps.drafts.save(updated);

  const response: ReviseDraftResponse = {
    receiptId: deps.ids.next(),
    idempotencyKey: req.idempotencyKey,
    resultKind: 'revised',
    draftId: updated.draftId,
    revision: updated.revision,
    updatedAt: updated.updatedAt,
  };

  await deps.receipts.save({
    receiptId: response.receiptId,
    idempotencyKey: req.idempotencyKey,
    requestFingerprint,
    response,
  });

  return { ok: true, value: response };
}

export default handler;
