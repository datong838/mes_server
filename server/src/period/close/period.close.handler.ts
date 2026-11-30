import { createHash } from 'node:crypto';

export type PeriodCloseErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PERIOD_NOT_FOUND'
  | 'PERIOD_ALREADY_CLOSED'
  | 'PERIOD_HAS_OPEN_ENTRIES'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface PeriodCloseRequest {
  periodId: string;
  closedBy: string;
  idempotencyKey: string;
  reason?: string;
}

export interface PeriodCloseResponse {
  periodId: string;
  status: 'CLOSED';
  closedAt: string;
  closedBy: string;
  idempotencyKey: string;
  replayed: boolean;
}

export interface PeriodRecord {
  periodId: string;
  status: 'OPEN' | 'CLOSED';
  openEntries: number;
  closedAt?: string;
  closedBy?: string;
  idempotencyKey?: string;
}

export interface PeriodCloseRepo {
  findById(periodId: string): Promise<PeriodRecord | null>;
  markClosed(input: {
    periodId: string;
    closedBy: string;
    closedAt: string;
    idempotencyKey: string;
  }): Promise<PeriodRecord>;
}

export interface PeriodCloseDeps {
  repo: PeriodCloseRepo;
  now?: () => Date;
}

export type PeriodCloseResult =
  | { ok: true; value: PeriodCloseResponse }
  | { ok: false; code: PeriodCloseErrorCode; message: string };

const PERIOD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ACTOR_RE = /^[A-Za-z0-9_.@-]{1,128}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const MAX_REASON_LEN = 512;

function fail(code: PeriodCloseErrorCode, message: string): PeriodCloseResult {
  return { ok: false, code, message };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

export function validatePeriodCloseRequest(
  raw: unknown,
): { ok: true; value: PeriodCloseRequest } | { ok: false; code: PeriodCloseErrorCode; message: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const body = raw as Record<string, unknown>;

  if (!isNonEmptyString(body['periodId']) || !PERIOD_ID_RE.test(body['periodId'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'periodId is invalid' };
  }
  if (!isNonEmptyString(body['closedBy']) || !ACTOR_RE.test(body['closedBy'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'closedBy is invalid' };
  }
  if (!isNonEmptyString(body['idempotencyKey']) || !IDEMPOTENCY_RE.test(body['idempotencyKey'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid' };
  }
  if (body['reason'] !== undefined) {
    if (typeof body['reason'] !== 'string' || body['reason'].length > MAX_REASON_LEN) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason is invalid' };
    }
  }

  const value: PeriodCloseRequest = {
    periodId: body['periodId'],
    closedBy: body['closedBy'],
    idempotencyKey: body['idempotencyKey'],
  };
  if (typeof body['reason'] === 'string') {
    value.reason = body['reason'];
  }
  return { ok: true, value };
}

export function fingerprintRequest(req: PeriodCloseRequest): string {
  return createHash('sha256')
    .update(`${req.periodId}\u0000${req.closedBy}\u0000${req.idempotencyKey}`)
    .digest('hex');
}

export async function closePeriod(
  raw: unknown,
  deps: PeriodCloseDeps,
): Promise<PeriodCloseResult> {
  const parsed = validatePeriodCloseRequest(raw);
  if (!parsed.ok) {
    return fail(parsed.code, parsed.message);
  }
  const req = parsed.value;
  const now = deps.now ?? (() => new Date());

  try {
    const record = await deps.repo.findById(req.periodId);
    if (record === null) {
      return fail('PERIOD_NOT_FOUND', `period ${req.periodId} not found`);
    }

    if (record.status === 'CLOSED') {
      if (record.idempotencyKey === req.idempotencyKey) {
        return {
          ok: true,
          value: {
            periodId: record.periodId,
            status: 'CLOSED',
            closedAt: record.closedAt ?? now().toISOString(),
            closedBy: record.closedBy ?? req.closedBy,
            idempotencyKey: req.idempotencyKey,
            replayed: true,
          },
        };
      }
      return fail('PERIOD_ALREADY_CLOSED', `period ${req.periodId} already closed`);
    }

    if (record.openEntries > 0) {
      return fail(
        'PERIOD_HAS_OPEN_ENTRIES',
        `period ${req.periodId} has ${record.openEntries} open entries`,
      );
    }

    const closedAt = now().toISOString();
    const updated = await deps.repo.markClosed({
      periodId: req.periodId,
      closedBy: req.closedBy,
      closedAt,
      idempotencyKey: req.idempotencyKey,
    });

    if (updated.status !== 'CLOSED') {
      return fail('INTERNAL_ERROR', 'period close did not persist');
    }

    return {
      ok: true,
      value: {
        periodId: updated.periodId,
        status: 'CLOSED',
        closedAt: updated.closedAt ?? closedAt,
        closedBy: updated.closedBy ?? req.closedBy,
        idempotencyKey: req.idempotencyKey,
        replayed: false,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return fail('INTERNAL_ERROR', message);
  }
}

export function createInMemoryPeriodCloseRepo(
  seed: readonly PeriodRecord[] = [],
): PeriodCloseRepo {
  const store = new Map<string, PeriodRecord>();
  for (const rec of seed) {
    store.set(rec.periodId, { ...rec });
  }
  return {
    async findById(periodId: string): Promise<PeriodRecord | null> {
      const rec = store.get(periodId);
      return rec ? { ...rec } : null;
    },
    async markClosed(input): Promise<PeriodRecord> {
      const existing = store.get(input.periodId);
      if (!existing) {
        throw new Error(`period ${input.periodId} not found`);
      }
      const next: PeriodRecord = {
        ...existing,
        status: 'CLOSED',
        closedAt: input.closedAt,
        closedBy: input.closedBy,
        idempotencyKey: input.idempotencyKey,
      };
      store.set(input.periodId, next);
      return { ...next };
    },
  };
}
