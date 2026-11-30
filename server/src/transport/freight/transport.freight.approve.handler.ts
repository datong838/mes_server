import { randomUUID } from 'node:crypto';

export type FreightApproveStatus = 'approved' | 'rejected';

export interface FreightApproveRequest {
  freightId: string;
  decision: FreightApproveStatus;
  approverId: string;
  comment?: string;
  idempotencyKey?: string;
}

export interface FreightApproveResult {
  freightId: string;
  status: FreightApproveStatus;
  approverId: string;
  comment: string | null;
  approvedAt: string;
  idempotencyKey: string;
  resultKind: 'freight.approve';
}

export type FreightApproveErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'ALREADY_DECIDED'
  | 'CONFLICT';

export interface FreightApproveError {
  code: FreightApproveErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: FreightApproveError };

export interface FreightRecord {
  freightId: string;
  status: 'draft' | 'pending' | 'approved' | 'rejected';
  approverId: string | null;
  comment: string | null;
  decidedAt: string | null;
}

export interface FreightApproveRepo {
  findById(freightId: string): Promise<FreightRecord | null>;
  saveDecision(
    freightId: string,
    decision: FreightApproveStatus,
    approverId: string,
    comment: string | null,
    decidedAt: string,
  ): Promise<FreightRecord>;
}

export interface FreightApproveDeps {
  repo: FreightApproveRepo;
  newId?: () => string;
  now?: () => Date;
}

export function isFreightApproveError<T>(v: T | FreightApproveError): v is FreightApproveError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(
  req: FreightApproveRequest,
): FreightApproveRequest | FreightApproveError {
  if (req == null || typeof req !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body is required' };
  }
  if (!isNonEmptyString(req.freightId)) {
    return { code: 'INVALID_ARGUMENT', message: 'freightId is required' };
  }
  if (!isNonEmptyString(req.approverId)) {
    return { code: 'INVALID_ARGUMENT', message: 'approverId is required' };
  }
  if (req.decision !== 'approved' && req.decision !== 'rejected') {
    return {
      code: 'INVALID_ARGUMENT',
      message: "decision must be 'approved' or 'rejected'",
    };
  }
  if (req.comment !== undefined && typeof req.comment !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'comment must be a string' };
  }
  if (req.idempotencyKey !== undefined && !isNonEmptyString(req.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string' };
  }
  return req;
}

export function createFreightApproveHandler(
  deps: FreightApproveDeps,
): (req: FreightApproveRequest) => Promise<HandlerResult<FreightApproveResult>> {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function handle(
    req: FreightApproveRequest,
  ): Promise<HandlerResult<FreightApproveResult>> {
    const validated = validate(req);
    if (isFreightApproveError(validated)) {
      return { ok: false, error: validated };
    }

    const record = await deps.repo.findById(validated.freightId);
    if (record === null) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: `freight ${validated.freightId} not found` },
      };
    }

    const idempotencyKey = validated.idempotencyKey ?? newId();
    const comment = validated.comment ?? null;

    if (record.status === 'approved' || record.status === 'rejected') {
      if (record.status === validated.decision && record.approverId === validated.approverId) {
        return {
          ok: true,
          data: {
            freightId: record.freightId,
            status: record.status,
            approverId: validated.approverId,
            comment: record.comment,
            approvedAt: record.decidedAt ?? now().toISOString(),
            idempotencyKey,
            resultKind: 'freight.approve',
          },
        };
      }
      return {
        ok: false,
        error: {
          code: 'ALREADY_DECIDED',
          message: `freight ${record.freightId} already decided as ${record.status}`,
        },
      };
    }

    if (record.status !== 'pending') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: `freight ${record.freightId} is in status ${record.status} and cannot be approved`,
        },
      };
    }

    const decidedAt = now().toISOString();
    const saved = await deps.repo.saveDecision(
      record.freightId,
      validated.decision,
      validated.approverId,
      comment,
      decidedAt,
    );

    return {
      ok: true,
      data: {
        freightId: saved.freightId,
        status: saved.status === 'rejected' ? 'rejected' : 'approved',
        approverId: validated.approverId,
        comment: saved.comment,
        approvedAt: saved.decidedAt ?? decidedAt,
        idempotencyKey,
        resultKind: 'freight.approve',
      },
    };
  };
}

export function createInMemoryFreightApproveRepo(
  seed: FreightRecord[] = [],
): FreightApproveRepo {
  const store = new Map<string, FreightRecord>();
  for (const item of seed) {
    store.set(item.freightId, { ...item });
  }
  return {
    async findById(freightId: string): Promise<FreightRecord | null> {
      const found = store.get(freightId);
      return found ? { ...found } : null;
    },
    async saveDecision(
      freightId: string,
      decision: FreightApproveStatus,
      approverId: string,
      comment: string | null,
      decidedAt: string,
    ): Promise<FreightRecord> {
      const existing = store.get(freightId);
      if (!existing) {
        throw new Error(`freight ${freightId} not found`);
      }
      const updated: FreightRecord = {
        ...existing,
        status: decision,
        approverId,
        comment,
        decidedAt,
      };
      store.set(freightId, updated);
      return { ...updated };
    },
  };
}
