import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  baseRevision: number;
  patch: Record<string, unknown>;
  idempotencyKey?: string;
  actor?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
  spec: Record<string, unknown>;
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

export interface HandlerSuccess {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface DraftRecord {
  draftId: string;
  revision: number;
  spec: Record<string, unknown>;
}

export interface DraftRepo {
  findById(draftId: string): DraftRecord | undefined;
  save(record: DraftRecord): void;
}

export interface ReceiptRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): ReceiptRecord | undefined;
  save(record: ReceiptRecord): void;
}

export interface Clock {
  now(): number;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  idGen: IdGenerator;
}

const MAX_PATCH_KEYS = 200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (!isPlainObject(input)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const draftId = input['draftId'];
  if (typeof draftId !== 'string' || draftId.trim().length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId must be a non-empty string' };
  }
  const baseRevision = input['baseRevision'];
  if (typeof baseRevision !== 'number' || !Number.isInteger(baseRevision) || baseRevision < 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'baseRevision must be a non-negative integer' };
  }
  const patch = input['patch'];
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }
  const patchKeys = Object.keys(patch);
  if (patchKeys.length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must not be empty' };
  }
  if (patchKeys.length > MAX_PATCH_KEYS) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: `patch must not exceed ${MAX_PATCH_KEYS} keys` };
  }
  const idempotencyKey = input['idempotencyKey'];
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string when provided' };
  }
  const actor = input['actor'];
  if (actor !== undefined && typeof actor !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'actor must be a string when provided' };
  }
  return {
    ok: true,
    value: {
      draftId,
      baseRevision,
      patch,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      ...(actor !== undefined ? { actor } : {}),
    },
  };
}

function fingerprint(req: ReviseDraftRequest): string {
  const normalized = {
    draftId: req.draftId,
    baseRevision: req.baseRevision,
    patch: req.patch,
    actor: req.actor ?? null,
  };
  return JSON.stringify(normalized);
}

function applyPatch(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): { spec: Record<string, unknown>; changed: boolean } {
  const spec: Record<string, unknown> = { ...base };
  let changed = false;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      if (Object.prototype.hasOwnProperty.call(spec, key)) {
        delete spec[key];
        changed = true;
      }
      continue;
    }
    if (JSON.stringify(spec[key]) !== JSON.stringify(value)) {
      spec[key] = value;
      changed = true;
    }
  }
  return { spec, changed };
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return function handler(input: unknown): HandlerResult {
    const validated = validateRequest(input);
    if (!('ok' in validated) || validated.ok !== true) {
      return validated as HandlerError;
    }
    const req = validated.value;
    const idempotencyKey = req.idempotencyKey ?? `auto-${req.draftId}-${req.baseRevision}`;
    const requestFingerprint = fingerprint(req);

    const existingReceipt = deps.receiptRepo.findByIdempotencyKey(idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.requestFingerprint !== requestFingerprint) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey reused with different request payload',
        };
      }
      return { ok: true, data: existingReceipt.response };
    }

    const draft = deps.draftRepo.findById(req.draftId);
    if (!draft) {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: `draft ${req.draftId} not found` };
    }
    if (draft.revision !== req.baseRevision) {
      return {
        ok: false,
        code: 'REVISION_CONFLICT',
        message: `baseRevision ${req.baseRevision} does not match current revision ${draft.revision}`,
      };
    }

    const { spec, changed } = applyPatch(draft.spec, req.patch);
    const nextRevision = changed ? draft.revision + 1 : draft.revision;
    const savedDraft: DraftRecord = { draftId: draft.draftId, revision: nextRevision, spec };
    deps.draftRepo.save(savedDraft);

    const response: ReviseDraftResponse = {
      receiptId: deps.idGen.next(),
      idempotencyKey,
      resultKind: changed ? 'revised' : 'unchanged',
      draftId: savedDraft.draftId,
      revision: savedDraft.revision,
      spec: savedDraft.spec,
    };

    deps.receiptRepo.save({ idempotencyKey, requestFingerprint, response });
    return { ok: true, data: response };
  };
}

export interface InMemoryStoreOptions {
  drafts?: DraftRecord[];
}

export function createInMemoryDeps(options: InMemoryStoreOptions = {}): HandlerDeps {
  const drafts = new Map<string, DraftRecord>();
  for (const d of options.drafts ?? []) {
    drafts.set(d.draftId, { draftId: d.draftId, revision: d.revision, spec: { ...d.spec } });
  }
  const receipts = new Map<string, ReceiptRecord>();
  let counter = 0;
  return {
    draftRepo: {
      findById(draftId: string): DraftRecord | undefined {
        const found = drafts.get(draftId);
        return found ? { draftId: found.draftId, revision: found.revision, spec: { ...found.spec } } : undefined;
      },
      save(record: DraftRecord): void {
        drafts.set(record.draftId, { draftId: record.draftId, revision: record.revision, spec: { ...record.spec } });
      },
    },
    receiptRepo: {
      findByIdempotencyKey(key: string): ReceiptRecord | undefined {
        return receipts.get(key);
      },
      save(record: ReceiptRecord): void {
        receipts.set(record.idempotencyKey, record);
      },
    },
    clock: { now: () => Date.now() },
    idGen: {
      next(): string {
        counter += 1;
        return `receipt-${counter}-${randomUUID()}`;
      },
    },
  };
}

export const handler = createReviseDraftHandler(createInMemoryDeps());

export default handler;
