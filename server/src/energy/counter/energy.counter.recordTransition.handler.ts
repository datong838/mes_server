import { randomUUID } from 'node:crypto';

/**
 * energy.counter.recordTransition
 *
 * Records a state transition of an energy counter (e.g. ACTIVE -> SUSPENDED)
 * with idempotency protection and strict input validation.
 *
 * Layering (co-located in this file):
 *  - handler: input validation + orchestration + error codes
 *  - service: business rules (transition legality, idempotency)
 *  - repo:    data access (in-memory store, swappable for DDL-backed store)
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CounterState = 'ACTIVE' | 'SUSPENDED' | 'CLOSED';

export interface RecordTransitionRequest {
  counterId: string;
  fromState: CounterState;
  toState: CounterState;
  reason?: string;
  /** Client supplied idempotency key. Required for safe retries. */
  idempotencyKey: string;
  /** ISO-8601 timestamp of when the transition occurred. */
  occurredAt?: string;
}

export interface RecordTransitionResponse {
  transitionId: string;
  counterId: string;
  fromState: CounterState;
  toState: CounterState;
  occurredAt: string;
  /** true when the response was replayed from a previous identical request. */
  replayed: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'COUNTER_NOT_FOUND'
  | 'ILLEGAL_TRANSITION'
  | 'IDEMPOTENCY_CONFLICT';

export interface ServiceError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface ServiceSuccess<T> {
  ok: true;
  value: T;
}

export type ServiceResult<T> = ServiceSuccess<T> | ServiceError;

interface TransitionRecord {
  transitionId: string;
  counterId: string;
  fromState: CounterState;
  toState: CounterState;
  reason?: string;
  occurredAt: string;
  idempotencyKey: string;
}

// ---------------------------------------------------------------------------
// Repo layer
// ---------------------------------------------------------------------------

export interface CounterRepo {
  getState(counterId: string): CounterState | undefined;
  setState(counterId: string, state: CounterState): void;
  findByIdempotencyKey(key: string): TransitionRecord | undefined;
  insertTransition(record: TransitionRecord): void;
}

export class InMemoryCounterRepo implements CounterRepo {
  private readonly states = new Map<string, CounterState>();
  private readonly byIdempotencyKey = new Map<string, TransitionRecord>();

  constructor(seed?: Record<string, CounterState>) {
    if (seed) {
      for (const [id, state] of Object.entries(seed)) {
        this.states.set(id, state);
      }
    }
  }

  getState(counterId: string): CounterState | undefined {
    return this.states.get(counterId);
  }

  setState(counterId: string, state: CounterState): void {
    this.states.set(counterId, state);
  }

  findByIdempotencyKey(key: string): TransitionRecord | undefined {
    return this.byIdempotencyKey.get(key);
  }

  insertTransition(record: TransitionRecord): void {
    this.byIdempotencyKey.set(record.idempotencyKey, record);
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const STATES: readonly CounterState[] = ['ACTIVE', 'SUSPENDED', 'CLOSED'];

const LEGAL_TRANSITIONS: Readonly<Record<CounterState, readonly CounterState[]>> = {
  ACTIVE: ['SUSPENDED', 'CLOSED'],
  SUSPENDED: ['ACTIVE', 'CLOSED'],
  CLOSED: [],
};

function isCounterState(value: unknown): value is CounterState {
  return typeof value === 'string' && (STATES as readonly string[]).includes(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isIsoTimestamp(value: string): boolean {
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed);
}

export function validateRequest(input: unknown): ServiceResult<RecordTransitionRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.counterId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'counterId is required' };
  }
  if (!isCounterState(raw.fromState)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'fromState must be one of ACTIVE|SUSPENDED|CLOSED' };
  }
  if (!isCounterState(raw.toState)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'toState must be one of ACTIVE|SUSPENDED|CLOSED' };
  }
  if (raw.fromState === raw.toState) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'fromState and toState must differ' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason must be a string when provided' };
  }
  if (raw.occurredAt !== undefined) {
    if (typeof raw.occurredAt !== 'string' || !isIsoTimestamp(raw.occurredAt)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'occurredAt must be a valid ISO-8601 timestamp' };
    }
  }

  return {
    ok: true,
    value: {
      counterId: raw.counterId,
      fromState: raw.fromState,
      toState: raw.toState,
      idempotencyKey: raw.idempotencyKey,
      ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
      ...(typeof raw.occurredAt === 'string' ? { occurredAt: raw.occurredAt } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Service layer
// ---------------------------------------------------------------------------

export class CounterTransitionService {
  constructor(private readonly repo: CounterRepo) {}

  recordTransition(req: RecordTransitionRequest): ServiceResult<RecordTransitionResponse> {
    // Idempotency: replay identical request, reject conflicting reuse.
    const existing = this.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      const sameRequest =
        existing.counterId === req.counterId &&
        existing.fromState === req.fromState &&
        existing.toState === req.toState;
      if (!sameRequest) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different transition',
        };
      }
      return {
        ok: true,
        value: {
          transitionId: existing.transitionId,
          counterId: existing.counterId,
          fromState: existing.fromState,
          toState: existing.toState,
          occurredAt: existing.occurredAt,
          replayed: true,
        },
      };
    }

    const currentState = this.repo.getState(req.counterId);
    if (currentState === undefined) {
      return { ok: false, code: 'COUNTER_NOT_FOUND', message: `counter ${req.counterId} not found` };
    }
    if (currentState !== req.fromState) {
      return {
        ok: false,
        code: 'ILLEGAL_TRANSITION',
        message: `counter ${req.counterId} is in state ${currentState}, expected ${req.fromState}`,
      };
    }
    const allowed = LEGAL_TRANSITIONS[req.fromState];
    if (!allowed.includes(req.toState)) {
      return {
        ok: false,
        code: 'ILLEGAL_TRANSITION',
        message: `transition ${req.fromState} -> ${req.toState} is not allowed`,
      };
    }

    const occurredAt = req.occurredAt ?? new Date().toISOString();
    const record: TransitionRecord = {
      transitionId: randomUUID(),
      counterId: req.counterId,
      fromState: req.fromState,
      toState: req.toState,
      ...(req.reason !== undefined ? { reason: req.reason } : {}),
      occurredAt,
      idempotencyKey: req.idempotencyKey,
    };

    this.repo.insertTransition(record);
    this.repo.setState(req.counterId, req.toState);

    return {
      ok: true,
      value: {
        transitionId: record.transitionId,
        counterId: record.counterId,
        fromState: record.fromState,
        toState: record.toState,
        occurredAt: record.occurredAt,
        replayed: false,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Handler layer
// ---------------------------------------------------------------------------

export interface HandlerContext {
  service: CounterTransitionService;
}

export function createHandler(repo: CounterRepo = new InMemoryCounterRepo()): HandlerContext {
  return { service: new CounterTransitionService(repo) };
}

export function handleRecordTransition(
  ctx: HandlerContext,
  input: unknown,
): ServiceResult<RecordTransitionResponse> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  return ctx.service.recordTransition(validated.value);
}
