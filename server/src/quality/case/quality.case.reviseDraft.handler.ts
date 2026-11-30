import { randomUUID } from 'node:crypto';

export type ResultKind = 'draft' | 'revised';

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENT_REPLAY';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface CaseDraftRecord {
  id: string;
  caseNo: string;
  title: string;
  description: string;
  status: 'draft' | 'revised';
  revision: number;
  updatedAt: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  caseId: string;
  revision: number;
  createdAt: string;
}

export interface ReviseDraftRequest {
  caseId: string;
  idempotencyKey: string;
  title?: string;
  description?: string;
  expectedRevision?: number;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  caseId: string;
  revision: number;
  status: 'revised';
  updatedAt: string;
}

export interface CaseRepo {
  findById(id: string): Promise<CaseDraftRecord | undefined>;
  save(record: CaseDraftRecord): Promise<CaseDraftRecord>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined>;
  save(record: ReceiptRecord): Promise<ReceiptRecord>;
}

export type IdGenerator = () => string;

export interface Clock {
  now(): string;
}

export interface HandlerDeps {
  caseRepo: CaseRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  newId?: IdGenerator;
}

function isMoldError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  const error: HandlerError = details ? { code, message, details } : { code, message };
  return { ok: false, error };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(input: unknown): HandlerResult<ReviseDraftResponse> | ReviseDraftRequest {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.caseId)) {
    return fail('INVALID_ARGUMENT', 'caseId is required');
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (raw.title !== undefined && typeof raw.title !== 'string') {
    return fail('INVALID_ARGUMENT', 'title must be a string');
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    return fail('INVALID_ARGUMENT', 'description must be a string');
  }
  if (raw.expectedRevision !== undefined) {
    if (typeof raw.expectedRevision !== 'number' || !Number.isInteger(raw.expectedRevision) || raw.expectedRevision < 0) {
      return fail('INVALID_ARGUMENT', 'expectedRevision must be a non-negative integer');
    }
  }
  if (raw.title === undefined && raw.description === undefined) {
    return fail('INVALID_ARGUMENT', 'at least one of title or description must be provided');
  }
  const req: ReviseDraftRequest = {
    caseId: raw.caseId,
    idempotencyKey: raw.idempotencyKey,
  };
  if (typeof raw.title === 'string') {
    req.title = raw.title;
  }
  if (typeof raw.description === 'string') {
    req.description = raw.description;
  }
  if (typeof raw.expectedRevision === 'number') {
    req.expectedRevision = raw.expectedRevision;
  }
  return req;
}

export function createInMemoryDeps(seed?: {
  cases?: CaseDraftRecord[];
  receipts?: ReceiptRecord[];
  now?: string;
}): HandlerDeps {
  const cases = new Map<string, CaseDraftRecord>();
  const receipts = new Map<string, ReceiptRecord>();
  for (const c of seed?.cases ?? []) {
    cases.set(c.id, { ...c });
  }
  for (const r of seed?.receipts ?? []) {
    receipts.set(r.idempotencyKey, { ...r });
  }
  let tick = 0;
  const base = seed?.now ?? '2024-01-01T00:00:00.000Z';
  const clock: Clock = {
    now(): string {
      tick += 1;
      const t = Date.parse(base) + tick * 1000;
      return new Date(t).toISOString();
    },
  };
  const caseRepo: CaseRepo = {
    async findById(id: string): Promise<CaseDraftRecord | undefined> {
      const found = cases.get(id);
      return found ? { ...found } : undefined;
    },
    async save(record: CaseDraftRecord): Promise<CaseDraftRecord> {
      cases.set(record.id, { ...record });
      return { ...record };
    },
  };
  const receiptRepo: ReceiptRepo = {
    async findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined> {
      const found = receipts.get(key);
      return found ? { ...found } : undefined;
    },
    async save(record: ReceiptRecord): Promise<ReceiptRecord> {
      receipts.set(record.idempotencyKey, { ...record });
      return { ...record };
    },
  };
  return { caseRepo, receiptRepo, clock };
}

export function createReviseDraftHandler(
  deps: HandlerDeps,
): (req: unknown) => Promise<HandlerResult<ReviseDraftResponse>> {
  const newId: IdGenerator = deps.newId ?? randomUUID;

  return async function reviseDraft(req: unknown): Promise<HandlerResult<ReviseDraftResponse>> {
    const validated = validate(req);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerResult<never>;
    }
    const input = validated as ReviseDraftRequest;

    const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(input.idempotencyKey);
    if (existingReceipt) {
      const replayCase = await deps.caseRepo.findById(existingReceipt.caseId);
      if (!replayCase) {
        return fail('NOT_FOUND', 'case not found for replayed receipt', {
          caseId: existingReceipt.caseId,
        });
      }
      const replay: ReviseDraftResponse = {
        receiptId: existingReceipt.receiptId,
        idempotencyKey: existingReceipt.idempotencyKey,
        resultKind: existingReceipt.resultKind,
        caseId: replayCase.id,
        revision: existingReceipt.revision,
        status: 'revised',
        updatedAt: replayCase.updatedAt,
      };
      return { ok: true, data: replay };
    }

    const record = await deps.caseRepo.findById(input.caseId);
    if (!record) {
      return fail('NOT_FOUND', 'case draft not found', { caseId: input.caseId });
    }
    if (record.status !== 'draft' && record.status !== 'revised') {
      return fail('CONFLICT', 'case is not editable', { status: record.status });
    }
    if (input.expectedRevision !== undefined && input.expectedRevision !== record.revision) {
      return fail('CONFLICT', 'revision mismatch', {
        expectedRevision: input.expectedRevision,
        actualRevision: record.revision,
      });
    }

    const now = deps.clock.now();
    const nextRevision = record.revision + 1;
    const updated: CaseDraftRecord = {
      ...record,
      title: input.title !== undefined ? input.title : record.title,
      description: input.description !== undefined ? input.description : record.description,
      status: 'revised',
      revision: nextRevision,
      updatedAt: now,
    };
    const saved = await deps.caseRepo.save(updated);

    const receipt: ReceiptRecord = {
      receiptId: newId(),
      idempotencyKey: input.idempotencyKey,
      resultKind: 'revised',
      caseId: saved.id,
      revision: saved.revision,
      createdAt: now,
    };
    const savedReceipt = await deps.receiptRepo.save(receipt);

    const response: ReviseDraftResponse = {
      receiptId: savedReceipt.receiptId,
      idempotencyKey: savedReceipt.idempotencyKey,
      resultKind: savedReceipt.resultKind,
      caseId: saved.id,
      revision: saved.revision,
      status: 'revised',
      updatedAt: saved.updatedAt,
    };
    return { ok: true, data: response };
  };
}

const defaultDeps: HandlerDeps = createInMemoryDeps();

export const handler = createReviseDraftHandler(defaultDeps);

export { isMoldError };
