import { randomUUID } from 'node:crypto';

export type MoldStopMaintenanceRequest = {
  moldId: string;
  reason: string;
  operatorId: string;
  idempotencyKey?: string;
  occurredAt?: string;
};

export type MoldStopMaintenanceResponse = {
  maintenanceId: string;
  moldId: string;
  status: 'STOPPED';
  reason: string;
  operatorId: string;
  occurredAt: string;
  idempotent: boolean;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MOLD_NOT_FOUND'
  | 'MOLD_ALREADY_STOPPED'
  | 'IDEMPOTENCY_CONFLICT';

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

export type MoldRecord = {
  moldId: string;
  status: 'ACTIVE' | 'STOPPED';
};

export type MaintenanceRecord = {
  maintenanceId: string;
  moldId: string;
  status: 'STOPPED';
  reason: string;
  operatorId: string;
  occurredAt: string;
  idempotencyKey: string;
};

export interface MoldRepo {
  findById(moldId: string): Promise<MoldRecord | null>;
  markStopped(moldId: string): Promise<void>;
}

export interface MaintenanceRepo {
  findByIdempotencyKey(key: string): Promise<MaintenanceRecord | null>;
  insert(record: MaintenanceRecord): Promise<void>;
}

export type Deps = {
  moldRepo: MoldRepo;
  maintenanceRepo: MaintenanceRepo;
  now: () => Date;
  newId: () => string;
};

const MOLD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OPERATOR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_REASON_LEN = 500;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(input: unknown): HandlerResult<MoldStopMaintenanceRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.moldId) || !MOLD_ID_RE.test(raw.moldId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'moldId is invalid' };
  }
  if (!isNonEmptyString(raw.reason) || raw.reason.trim().length > MAX_REASON_LEN) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason is invalid' };
  }
  if (!isNonEmptyString(raw.operatorId) || !OPERATOR_ID_RE.test(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId is invalid' };
  }
  if (raw.idempotencyKey !== undefined) {
    if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_KEY_RE.test(raw.idempotencyKey)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid' };
    }
  }
  if (raw.occurredAt !== undefined) {
    if (!isNonEmptyString(raw.occurredAt) || Number.isNaN(Date.parse(raw.occurredAt))) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'occurredAt is invalid' };
    }
  }

  const req: MoldStopMaintenanceRequest = {
    moldId: raw.moldId,
    reason: raw.reason.trim(),
    operatorId: raw.operatorId,
  };
  if (raw.idempotencyKey !== undefined) {
    req.idempotencyKey = raw.idempotencyKey;
  }
  if (raw.occurredAt !== undefined) {
    req.occurredAt = raw.occurredAt;
  }
  return { ok: true, value: req };
}

function toResponse(rec: MaintenanceRecord, idempotent: boolean): MoldStopMaintenanceResponse {
  return {
    maintenanceId: rec.maintenanceId,
    moldId: rec.moldId,
    status: rec.status,
    reason: rec.reason,
    operatorId: rec.operatorId,
    occurredAt: rec.occurredAt,
    idempotent,
  };
}

export async function stopMaintenance(
  input: unknown,
  deps: Deps,
): Promise<HandlerResult<MoldStopMaintenanceResponse>> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const idempotencyKey = req.idempotencyKey ?? `mold.stopMaintenance:${req.moldId}:${req.operatorId}`;

  const existing = await deps.maintenanceRepo.findByIdempotencyKey(idempotencyKey);
  if (existing) {
    if (existing.moldId !== req.moldId) {
      return {
        ok: false,
        code: 'IDEMPOTENCY_CONFLICT',
        message: 'idempotencyKey already used for another mold',
      };
    }
    return { ok: true, value: toResponse(existing, true) };
  }

  const mold = await deps.moldRepo.findById(req.moldId);
  if (!mold) {
    return { ok: false, code: 'MOLD_NOT_FOUND', message: `mold ${req.moldId} not found` };
  }
  if (mold.status === 'STOPPED') {
    return { ok: false, code: 'MOLD_ALREADY_STOPPED', message: `mold ${req.moldId} already stopped` };
  }

  const occurredAt = req.occurredAt ?? deps.now().toISOString();
  const record: MaintenanceRecord = {
    maintenanceId: deps.newId(),
    moldId: req.moldId,
    status: 'STOPPED',
    reason: req.reason,
    operatorId: req.operatorId,
    occurredAt,
    idempotencyKey,
  };

  await deps.maintenanceRepo.insert(record);
  await deps.moldRepo.markStopped(req.moldId);

  return { ok: true, value: toResponse(record, false) };
}

export function createDefaultDeps(): Deps {
  const molds = new Map<string, MoldRecord>();
  const maintenanceByKey = new Map<string, MaintenanceRecord>();
  return {
    moldRepo: {
      async findById(moldId: string): Promise<MoldRecord | null> {
        return molds.get(moldId) ?? null;
      },
      async markStopped(moldId: string): Promise<void> {
        const cur = molds.get(moldId);
        if (cur) {
          molds.set(moldId, { moldId: cur.moldId, status: 'STOPPED' });
        }
      },
    },
    maintenanceRepo: {
      async findByIdempotencyKey(key: string): Promise<MaintenanceRecord | null> {
        return maintenanceByKey.get(key) ?? null;
      },
      async insert(record: MaintenanceRecord): Promise<void> {
        maintenanceByKey.set(record.idempotencyKey, record);
      },
    },
    now: () => new Date(),
    newId: () => randomUUID(),
  };
}
