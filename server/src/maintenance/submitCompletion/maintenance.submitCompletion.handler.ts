import { randomUUID } from 'node:crypto';

export type MaintenanceCompletionStatus = 'submitted' | 'duplicate';

export interface SubmitCompletionRequest {
  readonly taskId: string;
  readonly workOrderId: string;
  readonly operatorId: string;
  readonly completedAt: string;
  readonly summary: string;
  readonly idempotencyKey: string;
}

export interface SubmitCompletionResponse {
  readonly completionId: string;
  readonly taskId: string;
  readonly workOrderId: string;
  readonly status: MaintenanceCompletionStatus;
  readonly completedAt: string;
  readonly recordedAt: string;
}

export type MaintenanceErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface MaintenanceError {
  readonly code: MaintenanceErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: MaintenanceError };

export interface CompletionRecord {
  readonly completionId: string;
  readonly taskId: string;
  readonly workOrderId: string;
  readonly operatorId: string;
  readonly completedAt: string;
  readonly summary: string;
  readonly idempotencyKey: string;
  readonly recordedAt: string;
}

export interface MaintenanceTaskRecord {
  readonly taskId: string;
  readonly workOrderId: string;
  readonly status: 'open' | 'completed' | 'cancelled';
}

export interface CompletionRepo {
  findTask(taskId: string): Promise<MaintenanceTaskRecord | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<CompletionRecord | null>;
  insertCompletion(record: CompletionRecord): Promise<void>;
  markTaskCompleted(taskId: string): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface SubmitCompletionDeps {
  readonly repo: CompletionRepo;
  readonly clock?: Clock;
  readonly idGenerator?: IdGenerator;
}

const ISO_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_SUMMARY_LENGTH = 2000;
const MAX_ID_LENGTH = 128;

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, ...(details ? { details } : {}) } };
}

export function validateSubmitCompletionRequest(
  input: unknown,
): HandlerResult<SubmitCompletionRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return invalid('request body must be a JSON object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw['taskId'], MAX_ID_LENGTH)) {
    return invalid('taskId is required and must be a non-empty string', { field: 'taskId' });
  }
  if (!isNonEmptyString(raw['workOrderId'], MAX_ID_LENGTH)) {
    return invalid('workOrderId is required and must be a non-empty string', { field: 'workOrderId' });
  }
  if (!isNonEmptyString(raw['operatorId'], MAX_ID_LENGTH)) {
    return invalid('operatorId is required and must be a non-empty string', { field: 'operatorId' });
  }
  if (!isNonEmptyString(raw['idempotencyKey'], MAX_ID_LENGTH)) {
    return invalid('idempotencyKey is required and must be a non-empty string', {
      field: 'idempotencyKey',
    });
  }
  if (!isNonEmptyString(raw['summary'], MAX_SUMMARY_LENGTH)) {
    return invalid(`summary is required and must be 1..${MAX_SUMMARY_LENGTH} characters`, {
      field: 'summary',
    });
  }
  const completedAt = raw['completedAt'];
  if (typeof completedAt !== 'string' || !ISO_DATE_TIME_RE.test(completedAt)) {
    return invalid('completedAt must be an ISO-8601 date-time string', { field: 'completedAt' });
  }
  if (Number.isNaN(Date.parse(completedAt))) {
    return invalid('completedAt is not a valid date-time', { field: 'completedAt' });
  }

  return {
    ok: true,
    value: {
      taskId: raw['taskId'],
      workOrderId: raw['workOrderId'],
      operatorId: raw['operatorId'],
      completedAt,
      summary: raw['summary'],
      idempotencyKey: raw['idempotencyKey'],
    },
  };
}

const systemClock: Clock = { now: () => new Date() };
const uuidGenerator: IdGenerator = { next: () => randomUUID() };

function toResponse(record: CompletionRecord, status: MaintenanceCompletionStatus): SubmitCompletionResponse {
  return {
    completionId: record.completionId,
    taskId: record.taskId,
    workOrderId: record.workOrderId,
    status,
    completedAt: record.completedAt,
    recordedAt: record.recordedAt,
  };
}

export async function submitCompletion(
  input: unknown,
  deps: SubmitCompletionDeps,
): Promise<HandlerResult<SubmitCompletionResponse>> {
  const validated = validateSubmitCompletionRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const clock = deps.clock ?? systemClock;
  const idGenerator = deps.idGenerator ?? uuidGenerator;

  try {
    const existing = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existing !== null) {
      if (existing.taskId !== req.taskId || existing.workOrderId !== req.workOrderId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'idempotencyKey already used for a different task/work order',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, value: toResponse(existing, 'duplicate') };
    }

    const task = await deps.repo.findTask(req.taskId);
    if (task === null) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'maintenance task not found', details: { taskId: req.taskId } },
      };
    }
    if (task.workOrderId !== req.workOrderId) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'task does not belong to the given work order',
          details: { taskId: req.taskId, workOrderId: req.workOrderId },
        },
      };
    }
    if (task.status === 'cancelled') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'cannot submit completion for a cancelled task',
          details: { taskId: req.taskId, status: task.status },
        },
      };
    }

    const record: CompletionRecord = {
      completionId: idGenerator.next(),
      taskId: req.taskId,
      workOrderId: req.workOrderId,
      operatorId: req.operatorId,
      completedAt: req.completedAt,
      summary: req.summary,
      idempotencyKey: req.idempotencyKey,
      recordedAt: clock.now().toISOString(),
    };

    await deps.repo.insertCompletion(record);
    if (task.status !== 'completed') {
      await deps.repo.markTaskCompleted(req.taskId);
    }

    return { ok: true, value: toResponse(record, 'submitted') };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

export function createInMemoryCompletionRepo(seed?: {
  tasks?: readonly MaintenanceTaskRecord[];
  completions?: readonly CompletionRecord[];
}): CompletionRepo {
  const tasks = new Map<string, MaintenanceTaskRecord>();
  for (const t of seed?.tasks ?? []) {
    tasks.set(t.taskId, t);
  }
  const completions = new Map<string, CompletionRecord>();
  for (const c of seed?.completions ?? []) {
    completions.set(c.idempotencyKey, c);
  }

  return {
    async findTask(taskId: string): Promise<MaintenanceTaskRecord | null> {
      return tasks.get(taskId) ?? null;
    },
    async findByIdempotencyKey(idempotencyKey: string): Promise<CompletionRecord | null> {
      return completions.get(idempotencyKey) ?? null;
    },
    async insertCompletion(record: CompletionRecord): Promise<void> {
      if (completions.has(record.idempotencyKey)) {
        throw new Error(`duplicate idempotencyKey: ${record.idempotencyKey}`);
      }
      completions.set(record.idempotencyKey, record);
    },
    async markTaskCompleted(taskId: string): Promise<void> {
      const task = tasks.get(taskId);
      if (task === undefined) {
        throw new Error(`task not found: ${taskId}`);
      }
      tasks.set(taskId, { ...task, status: 'completed' });
    },
  };
}
