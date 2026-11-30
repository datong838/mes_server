import { randomUUID } from 'node:crypto';

export type MaintenanceWorkOrderStatus =
  | 'draft'
  | 'scheduled'
  | 'in_progress'
  | 'completed'
  | 'cancelled';

export interface MaintenanceWorkOrderRecord {
  id: string;
  tenantId: string;
  assetId: string;
  status: MaintenanceWorkOrderStatus;
  assigneeId: string | null;
  startedAt: string | null;
  updatedAt: string;
}

export interface StartWorkRequest {
  tenantId: string;
  workOrderId: string;
  operatorId: string;
  idempotencyKey?: string;
}

export interface StartWorkResponse {
  workOrderId: string;
  status: MaintenanceWorkOrderStatus;
  startedAt: string;
  idempotentReplay: boolean;
}

export type StartWorkErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INVALID_STATE'
  | 'FORBIDDEN';

export interface StartWorkError {
  code: StartWorkErrorCode;
  message: string;
}

export type StartWorkResult =
  | { ok: true; data: StartWorkResponse }
  | { ok: false; error: StartWorkError };

export function isStartWorkError<T>(value: T | StartWorkError): value is StartWorkError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { code?: unknown }).code === 'string' &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}

export interface WorkOrderRepo {
  findById(tenantId: string, workOrderId: string): Promise<MaintenanceWorkOrderRecord | null>;
  save(record: MaintenanceWorkOrderRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<StartWorkResponse | null>;
  put(key: string, value: StartWorkResponse): Promise<void>;
}

export interface StartWorkDeps {
  repo: WorkOrderRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
  newId?: () => string;
}

const ALLOWED_FROM: ReadonlySet<MaintenanceWorkOrderStatus> = new Set<MaintenanceWorkOrderStatus>([
  'draft',
  'scheduled',
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): StartWorkRequest | StartWorkError {
  if (input === null || typeof input !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId)) {
    return { code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(raw.workOrderId)) {
    return { code: 'INVALID_ARGUMENT', message: 'workOrderId is required' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string' };
  }
  const req: StartWorkRequest = {
    tenantId: raw.tenantId,
    workOrderId: raw.workOrderId,
    operatorId: raw.operatorId,
  };
  if (isNonEmptyString(raw.idempotencyKey)) {
    req.idempotencyKey = raw.idempotencyKey;
  }
  return req;
}

function buildIdempotencyKey(req: StartWorkRequest): string {
  const suffix = req.idempotencyKey ?? 'default';
  return `maintenance.startWork:${req.tenantId}:${req.workOrderId}:${suffix}`;
}

export async function startWork(
  deps: StartWorkDeps,
  input: unknown,
): Promise<StartWorkResult> {
  const validated = validateRequest(input);
  if (isStartWorkError(validated)) {
    return { ok: false, error: validated };
  }
  const req = validated;

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;
  const idemKey = buildIdempotencyKey(req);

  const replay = await deps.idempotency.get(idemKey);
  if (replay !== null) {
    return { ok: true, data: { ...replay, idempotentReplay: true } };
  }

  const record = await deps.repo.findById(req.tenantId, req.workOrderId);
  if (record === null) {
    return { ok: false, error: { code: 'NOT_FOUND', message: 'work order not found' } };
  }
  if (record.tenantId !== req.tenantId) {
    return { ok: false, error: { code: 'FORBIDDEN', message: 'tenant mismatch' } };
  }
  if (!ALLOWED_FROM.has(record.status)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_STATE',
        message: `cannot start work order in status ${record.status}`,
      },
    };
  }

  const startedAt = now().toISOString();
  const updated: MaintenanceWorkOrderRecord = {
    ...record,
    id: record.id.length > 0 ? record.id : newId(),
    status: 'in_progress',
    assigneeId: req.operatorId,
    startedAt,
    updatedAt: startedAt,
  };
  await deps.repo.save(updated);

  const response: StartWorkResponse = {
    workOrderId: updated.id,
    status: updated.status,
    startedAt,
    idempotentReplay: false,
  };
  await deps.idempotency.put(idemKey, response);
  return { ok: true, data: response };
}

export interface StartWorkHandlerContext {
  deps: StartWorkDeps;
}

export async function handleStartWork(
  ctx: StartWorkHandlerContext,
  body: unknown,
): Promise<StartWorkResult> {
  return startWork(ctx.deps, body);
}
