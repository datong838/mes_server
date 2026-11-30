import { randomUUID } from 'node:crypto';

export type ActionState = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface CaptureActionStateRequest {
  scheduleId: string;
  actionId: string;
  state: ActionState;
  capturedAt?: string;
  idempotencyKey?: string;
  payload?: Record<string, unknown>;
}

export interface CaptureActionStateResponse {
  captureId: string;
  scheduleId: string;
  actionId: string;
  state: ActionState;
  capturedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

export interface ActionStateRecord {
  captureId: string;
  scheduleId: string;
  actionId: string;
  state: ActionState;
  capturedAt: string;
  idempotencyKey: string | null;
  payload: Record<string, unknown> | null;
}

export interface ActionStateRepo {
  findByIdempotencyKey(key: string): Promise<ActionStateRecord | null>;
  insert(record: ActionStateRecord): Promise<ActionStateRecord>;
  scheduleExists(scheduleId: string): Promise<boolean>;
}

export class InMemoryActionStateRepo implements ActionStateRepo {
  private readonly byIdempotencyKey = new Map<string, ActionStateRecord>();
  private readonly scheduleIds: Set<string>;

  constructor(scheduleIds: string[] = []) {
    this.scheduleIds = new Set(scheduleIds);
  }

  async findByIdempotencyKey(key: string): Promise<ActionStateRecord | null> {
    return this.byIdempotencyKey.get(key) ?? null;
  }

  async insert(record: ActionStateRecord): Promise<ActionStateRecord> {
    if (record.idempotencyKey !== null) {
      const existing = this.byIdempotencyKey.get(record.idempotencyKey);
      if (existing) {
        return existing;
      }
      this.byIdempotencyKey.set(record.idempotencyKey, record);
    }
    return record;
  }

  async scheduleExists(scheduleId: string): Promise<boolean> {
    return this.scheduleIds.has(scheduleId);
  }
}

const VALID_STATES: readonly ActionState[] = [
  'pending',
  'running',
  'succeeded',
  'failed',
  'cancelled',
];

const ISO_8601_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateCaptureActionStateRequest(
  input: unknown,
): HandlerResult<CaptureActionStateRequest> {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }

  const { scheduleId, actionId, state, capturedAt, idempotencyKey, payload } = input;

  if (!isNonEmptyString(scheduleId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'scheduleId is required', details: { field: 'scheduleId' } },
    };
  }

  if (!isNonEmptyString(actionId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'actionId is required', details: { field: 'actionId' } },
    };
  }

  if (!isNonEmptyString(state) || !VALID_STATES.includes(state as ActionState)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `state must be one of ${VALID_STATES.join(', ')}`,
        details: { field: 'state' },
      },
    };
  }

  if (capturedAt !== undefined && (!isNonEmptyString(capturedAt) || !ISO_8601_RE.test(capturedAt))) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'capturedAt must be an ISO-8601 timestamp',
        details: { field: 'capturedAt' },
      },
    };
  }

  if (idempotencyKey !== undefined && !isNonEmptyString(idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey must be a non-empty string when provided',
        details: { field: 'idempotencyKey' },
      },
    };
  }

  if (payload !== undefined && !isPlainObject(payload)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'payload must be a plain object when provided',
        details: { field: 'payload' },
      },
    };
  }

  return {
    ok: true,
    value: {
      scheduleId: scheduleId.trim(),
      actionId: actionId.trim(),
      state: state as ActionState,
      capturedAt: capturedAt as string | undefined,
      idempotencyKey: idempotencyKey as string | undefined,
      payload: payload as Record<string, unknown> | undefined,
    },
  };
}

export interface CaptureActionStateDeps {
  repo: ActionStateRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function captureActionStateService(
  req: CaptureActionStateRequest,
  deps: CaptureActionStateDeps,
): Promise<HandlerResult<CaptureActionStateResponse>> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  try {
    if (req.idempotencyKey) {
      const existing = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
      if (existing) {
        if (existing.scheduleId !== req.scheduleId || existing.actionId !== req.actionId) {
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message: 'idempotencyKey already used for a different schedule/action',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return {
          ok: true,
          value: {
            captureId: existing.captureId,
            scheduleId: existing.scheduleId,
            actionId: existing.actionId,
            state: existing.state,
            capturedAt: existing.capturedAt,
            idempotentReplay: true,
          },
        };
      }
    }

    const exists = await deps.repo.scheduleExists(req.scheduleId);
    if (!exists) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'schedule not found',
          details: { scheduleId: req.scheduleId },
        },
      };
    }

    const capturedAt = req.capturedAt ?? now().toISOString();
    const record: ActionStateRecord = {
      captureId: newId(),
      scheduleId: req.scheduleId,
      actionId: req.actionId,
      state: req.state,
      capturedAt,
      idempotencyKey: req.idempotencyKey ?? null,
      payload: req.payload ?? null,
    };

    const stored = await deps.repo.insert(record);

    return {
      ok: true,
      value: {
        captureId: stored.captureId,
        scheduleId: stored.scheduleId,
        actionId: stored.actionId,
        state: stored.state,
        capturedAt: stored.capturedAt,
        idempotentReplay: stored.captureId !== record.captureId,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL',
        message: err instanceof Error ? err.message : 'unexpected error',
      },
    };
  }
}

export async function captureActionStateHandler(
  input: unknown,
  deps: CaptureActionStateDeps,
): Promise<HandlerResult<CaptureActionStateResponse>> {
  const validated = validateCaptureActionStateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  return captureActionStateService(validated.value, deps);
}

export const apiId = 'schedule.captureActionState' as const;
