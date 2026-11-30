import { randomUUID } from 'node:crypto';

export type ExpenseStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'posted';

export interface ExpenseRecord {
  id: string;
  tenantId: string;
  status: ExpenseStatus;
  amountCents: number;
  currency: string;
  approvedBy: string | null;
  approvedAt: string | null;
  postedAt: string | null;
  version: number;
}

export interface ApprovePostRequest {
  tenantId: string;
  expenseId: string;
  actorId: string;
  idempotencyKey: string;
  approve: boolean;
  comment?: string;
}

export interface ApprovePostResponse {
  expenseId: string;
  status: ExpenseStatus;
  approvedBy: string | null;
  approvedAt: string | null;
  postedAt: string | null;
  version: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; value: ApprovePostResponse }
  | { ok: false; error: HandlerError };

export interface ExpenseRepo {
  findById(tenantId: string, expenseId: string): Promise<ExpenseRecord | null>;
  save(record: ExpenseRecord): Promise<void>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<{ requestHash: string; response: ApprovePostResponse } | null>;
  put(tenantId: string, key: string, requestHash: string, response: ApprovePostResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface Deps {
  expenseRepo: ExpenseRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const TENANT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function validate(input: unknown): { ok: true; value: ApprovePostRequest } | { ok: false; error: HandlerError } {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId) || !TENANT_RE.test(raw.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is invalid', details: { field: 'tenantId' } } };
  }
  if (!isNonEmptyString(raw.expenseId) || !ID_RE.test(raw.expenseId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'expenseId is invalid', details: { field: 'expenseId' } } };
  }
  if (!isNonEmptyString(raw.actorId) || !ID_RE.test(raw.actorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'actorId is invalid', details: { field: 'actorId' } } };
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !KEY_RE.test(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid', details: { field: 'idempotencyKey' } } };
  }
  if (typeof raw.approve !== 'boolean') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'approve must be a boolean', details: { field: 'approve' } } };
  }
  if (raw.comment !== undefined && (typeof raw.comment !== 'string' || raw.comment.length > 2000)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'comment is invalid', details: { field: 'comment' } } };
  }
  return {
    ok: true,
    value: {
      tenantId: raw.tenantId,
      expenseId: raw.expenseId,
      actorId: raw.actorId,
      idempotencyKey: raw.idempotencyKey,
      approve: raw.approve,
      comment: raw.comment as string | undefined,
    },
  };
}

function requestHash(req: ApprovePostRequest): string {
  return [req.tenantId, req.expenseId, req.actorId, req.approve ? '1' : '0', req.comment ?? ''].join('|');
}

function toResponse(rec: ExpenseRecord, replay: boolean): ApprovePostResponse {
  return {
    expenseId: rec.id,
    status: rec.status,
    approvedBy: rec.approvedBy,
    approvedAt: rec.approvedAt,
    postedAt: rec.postedAt,
    version: rec.version,
    idempotentReplay: replay,
  };
}

function isTerminal(status: ExpenseStatus): boolean {
  return status === 'approved' || status === 'rejected' || status === 'posted';
}

export async function handleApprovePost(input: unknown, deps: Deps): Promise<HandlerResult> {
  const parsed = validate(input);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }
  const req = parsed.value;
  const hash = requestHash(req);

  const existing = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
  if (existing) {
    if (existing.requestHash !== hash) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey reused with different payload',
          details: { idempotencyKey: req.idempotencyKey },
        },
      };
    }
    return { ok: true, value: { ...existing.response, idempotentReplay: true } };
  }

  const record = await deps.expenseRepo.findById(req.tenantId, req.expenseId);
  if (!record) {
    return {
      ok: false,
      error: { code: 'NOT_FOUND', message: 'expense not found', details: { expenseId: req.expenseId } },
    };
  }

  if (isTerminal(record.status)) {
    return {
      ok: false,
      error: {
        code: 'CONFLICT_STATE',
        message: `expense already in terminal state: ${record.status}`,
        details: { expenseId: record.id, status: record.status },
      },
    };
  }

  if (record.status !== 'submitted') {
    return {
      ok: false,
      error: {
        code: 'CONFLICT_STATE',
        message: `expense must be submitted before approve/post, current: ${record.status}`,
        details: { expenseId: record.id, status: record.status },
      },
    };
  }

  const nowIso = deps.clock.now().toISOString();
  const updated: ExpenseRecord = req.approve
    ? {
        ...record,
        status: 'approved',
        approvedBy: req.actorId,
        approvedAt: nowIso,
        postedAt: null,
        version: record.version + 1,
      }
    : {
        ...record,
        status: 'rejected',
        approvedBy: req.actorId,
        approvedAt: nowIso,
        postedAt: null,
        version: record.version + 1,
      };

  await deps.expenseRepo.save(updated);
  const response = toResponse(updated, false);
  await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, hash, response);
  return { ok: true, value: response };
}

export function createInMemoryDeps(seed: ExpenseRecord[] = []): Deps {
  const store = new Map<string, ExpenseRecord>();
  for (const r of seed) {
    store.set(`${r.tenantId}:${r.id}`, { ...r });
  }
  const idem = new Map<string, { requestHash: string; response: ApprovePostResponse }>();
  return {
    expenseRepo: {
      async findById(tenantId, expenseId) {
        const found = store.get(`${tenantId}:${expenseId}`);
        return found ? { ...found } : null;
      },
      async save(record) {
        store.set(`${record.tenantId}:${record.id}`, { ...record });
      },
    },
    idempotencyRepo: {
      async get(tenantId, key) {
        const found = idem.get(`${tenantId}:${key}`);
        return found ? { requestHash: found.requestHash, response: { ...found.response } } : null;
      },
      async put(tenantId, key, requestHash, response) {
        idem.set(`${tenantId}:${key}`, { requestHash, response: { ...response } });
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
  };
}

export function newExpenseId(): string {
  return randomUUID();
}
