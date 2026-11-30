import { createHash } from 'node:crypto';

export type FreezeInputsRequest = {
  scheduleId: string;
  freezeReason?: string;
  idempotencyKey: string;
  actorId: string;
};

export type FreezeInputsResponse = {
  scheduleId: string;
  frozen: boolean;
  frozenAt: string;
  freezeReason: string | null;
  idempotencyKey: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'SCHEDULE_NOT_FOUND'
  | 'ALREADY_FROZEN'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

export interface ScheduleRepo {
  findById(scheduleId: string): Promise<ScheduleRecord | null>;
  markFrozen(scheduleId: string, frozenAt: string, freezeReason: string | null): Promise<void>;
}

export interface IdempotencyRepo {
  get(key: string): Promise<IdempotencyRecord | null>;
  put(record: IdempotencyRecord): Promise<void>;
}

export type ScheduleRecord = {
  scheduleId: string;
  frozen: boolean;
  frozenAt: string | null;
  freezeReason: string | null;
};

export type IdempotencyRecord = {
  key: string;
  requestHash: string;
  response: FreezeInputsResponse;
};

export type Deps = {
  scheduleRepo: ScheduleRepo;
  idempotencyRepo: IdempotencyRepo;
  now: () => Date;
};

const SCHEDULE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const ACTOR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_REASON_LEN = 512;

function hashRequest(req: FreezeInputsRequest): string {
  const canonical = JSON.stringify({
    scheduleId: req.scheduleId,
    freezeReason: req.freezeReason ?? null,
    actorId: req.actorId,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function validate(input: unknown): HandlerResult<FreezeInputsRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  const scheduleId = raw['scheduleId'];
  if (typeof scheduleId !== 'string' || !SCHEDULE_ID_RE.test(scheduleId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'scheduleId is invalid' };
  }

  const idempotencyKey = raw['idempotencyKey'];
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid' };
  }

  const actorId = raw['actorId'];
  if (typeof actorId !== 'string' || !ACTOR_ID_RE.test(actorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'actorId is invalid' };
  }

  const rawReason = raw['freezeReason'];
  let freezeReason: string | undefined;
  if (rawReason !== undefined && rawReason !== null) {
    if (typeof rawReason !== 'string' || rawReason.length > MAX_REASON_LEN) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'freezeReason is invalid' };
    }
    freezeReason = rawReason;
  }

  return {
    ok: true,
    value: {
      scheduleId,
      idempotencyKey,
      actorId,
      ...(freezeReason !== undefined ? { freezeReason } : {}),
    },
  };
}

async function execute(deps: Deps, req: FreezeInputsRequest): Promise<HandlerResult<FreezeInputsResponse>> {
  const requestHash = hashRequest(req);

  const existing = await deps.idempotencyRepo.get(req.idempotencyKey);
  if (existing !== null) {
    if (existing.requestHash !== requestHash) {
      return {
        ok: false,
        code: 'IDEMPOTENCY_CONFLICT',
        message: 'idempotencyKey reused with different payload',
      };
    }
    return { ok: true, value: existing.response };
  }

  const schedule = await deps.scheduleRepo.findById(req.scheduleId);
  if (schedule === null) {
    return { ok: false, code: 'SCHEDULE_NOT_FOUND', message: 'schedule not found' };
  }
  if (schedule.frozen) {
    return { ok: false, code: 'ALREADY_FROZEN', message: 'schedule inputs already frozen' };
  }

  const frozenAt = deps.now().toISOString();
  const freezeReason = req.freezeReason ?? null;
  await deps.scheduleRepo.markFrozen(req.scheduleId, frozenAt, freezeReason);

  const response: FreezeInputsResponse = {
    scheduleId: req.scheduleId,
    frozen: true,
    frozenAt,
    freezeReason,
    idempotencyKey: req.idempotencyKey,
  };

  await deps.idempotencyRepo.put({
    key: req.idempotencyKey,
    requestHash,
    response,
  });

  return { ok: true, value: response };
}

export async function handleFreezeInputs(
  deps: Deps,
  input: unknown,
): Promise<HandlerResult<FreezeInputsResponse>> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }
  try {
    return await execute(deps, validated.value);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, code: 'INTERNAL_ERROR', message };
  }
}

export const apiId = 'schedule.freezeInputs';
