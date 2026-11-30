import { randomUUID } from 'node:crypto';

export type ExecutionPhase =
  | 'PLANNED'
  | 'RELEASED'
  | 'IN_PROGRESS'
  | 'PAUSED'
  | 'COMPLETED'
  | 'CANCELLED';

const PHASE_ORDER: readonly ExecutionPhase[] = [
  'PLANNED',
  'RELEASED',
  'IN_PROGRESS',
  'PAUSED',
  'COMPLETED',
  'CANCELLED',
];

const ALLOWED_TRANSITIONS: Readonly<Record<ExecutionPhase, readonly ExecutionPhase[]>> = {
  PLANNED: ['RELEASED', 'CANCELLED'],
  RELEASED: ['IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['PAUSED', 'COMPLETED', 'CANCELLED'],
  PAUSED: ['IN_PROGRESS', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

export interface ChangeExecutionPhaseRequest {
  readonly executionId: string;
  readonly targetPhase: ExecutionPhase;
  readonly reason?: string;
  readonly idempotencyKey: string;
  readonly operatorId: string;
}

export interface ChangeExecutionPhaseResponse {
  readonly executionId: string;
  readonly previousPhase: ExecutionPhase;
  readonly currentPhase: ExecutionPhase;
  readonly changedAt: string;
  readonly idempotencyKey: string;
  readonly replayed: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'ILLEGAL_TRANSITION'
  | 'INTERNAL';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

export interface ExecutionRecord {
  readonly executionId: string;
  readonly phase: ExecutionPhase;
  readonly updatedAt: string;
}

export interface IdempotencyRecord {
  readonly idempotencyKey: string;
  readonly executionId: string;
  readonly response: ChangeExecutionPhaseResponse;
}

/** 数据访问层（repo）：内存实现，接口与冻结表结构对齐，可替换为真实 DB 适配器。 */
export interface ExecutionRepo {
  findById(executionId: string): Promise<ExecutionRecord | null>;
  updatePhase(executionId: string, phase: ExecutionPhase, updatedAt: string): Promise<ExecutionRecord>;
}

export interface IdempotencyRepo {
  find(idempotencyKey: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryExecutionRepo implements ExecutionRepo {
  private readonly store = new Map<string, ExecutionRecord>();

  constructor(seed: readonly ExecutionRecord[] = []) {
    for (const record of seed) {
      this.store.set(record.executionId, record);
    }
  }

  async findById(executionId: string): Promise<ExecutionRecord | null> {
    return this.store.get(executionId) ?? null;
  }

  async updatePhase(
    executionId: string,
    phase: ExecutionPhase,
    updatedAt: string,
  ): Promise<ExecutionRecord> {
    const existing = this.store.get(executionId);
    if (!existing) {
      throw new Error(`execution not found: ${executionId}`);
    }
    const next: ExecutionRecord = { executionId, phase, updatedAt };
    this.store.set(executionId, next);
    return next;
  }
}

export class InMemoryIdempotencyRepo implements IdempotencyRepo {
  private readonly store = new Map<string, IdempotencyRecord>();

  async find(idempotencyKey: string): Promise<IdempotencyRecord | null> {
    return this.store.get(idempotencyKey) ?? null;
  }

  async save(record: IdempotencyRecord): Promise<void> {
    this.store.set(record.idempotencyKey, record);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isExecutionPhase(value: unknown): value is ExecutionPhase {
  return typeof value === 'string' && (PHASE_ORDER as readonly string[]).includes(value);
}

function validateRequest(input: unknown): HandlerResult<ChangeExecutionPhaseRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.executionId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'executionId is required', details: { field: 'executionId' } },
    };
  }
  if (!isExecutionPhase(raw.targetPhase)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `targetPhase must be one of ${PHASE_ORDER.join(', ')}`,
        details: { field: 'targetPhase' },
      },
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey is required',
        details: { field: 'idempotencyKey' },
      },
    };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required', details: { field: 'operatorId' } },
    };
  }
  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'reason must be a string', details: { field: 'reason' } },
    };
  }

  const request: ChangeExecutionPhaseRequest = {
    executionId: raw.executionId,
    targetPhase: raw.targetPhase,
    idempotencyKey: raw.idempotencyKey,
    operatorId: raw.operatorId,
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
  };
  return { ok: true, value: request };
}

export interface ChangeExecutionPhaseDeps {
  readonly executionRepo: ExecutionRepo;
  readonly idempotencyRepo: IdempotencyRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export interface ChangeExecutionPhaseService {
  execute(input: unknown): Promise<HandlerResult<ChangeExecutionPhaseResponse>>;
}

export function createChangeExecutionPhaseService(
  deps: ChangeExecutionPhaseDeps,
): ChangeExecutionPhaseService {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  return {
    async execute(input: unknown): Promise<HandlerResult<ChangeExecutionPhaseResponse>> {
      const validated = validateRequest(input);
      if (!validated.ok) {
        return validated;
      }
      const request = validated.value;

      try {
        const existingIdem = await deps.idempotencyRepo.find(request.idempotencyKey);
        if (existingIdem) {
          if (existingIdem.executionId !== request.executionId) {
            return {
              ok: false,
              error: {
                code: 'CONFLICT',
                message: 'idempotencyKey already used for a different execution',
                details: { idempotencyKey: request.idempotencyKey },
              },
            };
          }
          return { ok: true, value: { ...existingIdem.response, replayed: true } };
        }

        const execution = await deps.executionRepo.findById(request.executionId);
        if (!execution) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              message: `execution not found: ${request.executionId}`,
              details: { executionId: request.executionId },
            },
          };
        }

        const previousPhase = execution.phase;
        if (previousPhase === request.targetPhase) {
          const changedAt = now().toISOString();
          const response: ChangeExecutionPhaseResponse = {
            executionId: request.executionId,
            previousPhase,
            currentPhase: previousPhase,
            changedAt,
            idempotencyKey: request.idempotencyKey,
            replayed: false,
          };
          await deps.idempotencyRepo.save({
            idempotencyKey: request.idempotencyKey,
            executionId: request.executionId,
            response,
          });
          return { ok: true, value: response };
        }

        const allowed = ALLOWED_TRANSITIONS[previousPhase];
        if (!allowed.includes(request.targetPhase)) {
          return {
            ok: false,
            error: {
              code: 'ILLEGAL_TRANSITION',
              message: `cannot change phase from ${previousPhase} to ${request.targetPhase}`,
              details: {
                executionId: request.executionId,
                previousPhase,
                targetPhase: request.targetPhase,
                allowed: allowed.join(', '),
              },
            },
          };
        }

        const changedAt = now().toISOString();
        const updated = await deps.executionRepo.updatePhase(
          request.executionId,
          request.targetPhase,
          changedAt,
        );

        const response: ChangeExecutionPhaseResponse = {
          executionId: updated.executionId,
          previousPhase,
          currentPhase: updated.phase,
          changedAt: updated.updatedAt,
          idempotencyKey: request.idempotencyKey,
          replayed: false,
        };

        await deps.idempotencyRepo.save({
          idempotencyKey: request.idempotencyKey,
          executionId: request.executionId,
          response,
        });

        void newId;
        return { ok: true, value: response };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'unexpected error';
        return { ok: false, error: { code: 'INTERNAL', message } };
      }
    },
  };
}

export interface HandlerContext {
  readonly service: ChangeExecutionPhaseService;
}

export function createHandler(deps: ChangeExecutionPhaseDeps): HandlerContext {
  return { service: createChangeExecutionPhaseService(deps) };
}

export async function handleChangeExecutionPhase(
  ctx: HandlerContext,
  input: unknown,
): Promise<HandlerResult<ChangeExecutionPhaseResponse>> {
  return ctx.service.execute(input);
}
