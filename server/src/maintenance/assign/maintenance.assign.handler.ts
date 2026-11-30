import { randomUUID } from 'node:crypto';

export type MaintenanceAssignStatus = 'assigned' | 'unassigned';

export interface MaintenanceAssignRequest {
  workOrderId: string;
  assigneeId: string;
  assigneeName?: string;
  note?: string;
  idempotencyKey?: string;
}

export interface MaintenanceAssignResponse {
  assignmentId: string;
  workOrderId: string;
  assigneeId: string;
  assigneeName: string | null;
  note: string | null;
  status: MaintenanceAssignStatus;
  assignedAt: string;
  idempotentReplay: boolean;
}

export type MaintenanceAssignErrorCode =
  | 'INVALID_ARGUMENT'
  | 'WORK_ORDER_NOT_FOUND'
  | 'ASSIGNEE_NOT_FOUND'
  | 'WORK_ORDER_ALREADY_ASSIGNED'
  | 'CONFLICT_IDEMPOTENCY'
  | 'INTERNAL_ERROR';

export interface MaintenanceAssignError {
  code: MaintenanceAssignErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type MaintenanceAssignResult =
  | { ok: true; data: MaintenanceAssignResponse }
  | { ok: false; error: MaintenanceAssignError };

export interface WorkOrderRecord {
  id: string;
  status: string;
  assigneeId: string | null;
}

export interface AssigneeRecord {
  id: string;
  name: string;
  active: boolean;
}

export interface AssignmentRecord {
  assignmentId: string;
  workOrderId: string;
  assigneeId: string;
  assigneeName: string | null;
  note: string | null;
  status: MaintenanceAssignStatus;
  assignedAt: string;
  idempotencyKey: string | null;
}

export interface MaintenanceAssignRepo {
  findWorkOrder(workOrderId: string): Promise<WorkOrderRecord | null>;
  findAssignee(assigneeId: string): Promise<AssigneeRecord | null>;
  findByIdempotencyKey(key: string): Promise<AssignmentRecord | null>;
  saveAssignment(record: AssignmentRecord): Promise<void>;
  markWorkOrderAssigned(workOrderId: string, assigneeId: string): Promise<void>;
}

export interface MaintenanceAssignDeps {
  repo: MaintenanceAssignRepo;
  newId?: () => string;
  now?: () => Date;
}

export function isMaintenanceAssignError<T>(
  value: T | MaintenanceAssignError,
): value is MaintenanceAssignError {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalidArgument(message: string, details?: Record<string, unknown>): MaintenanceAssignResult {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

function validateRequest(input: unknown): MaintenanceAssignRequest | MaintenanceAssignError {
  if (input == null || typeof input !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.workOrderId)) {
    return { code: 'INVALID_ARGUMENT', message: 'workOrderId is required', details: { field: 'workOrderId' } };
  }
  if (!isNonEmptyString(raw.assigneeId)) {
    return { code: 'INVALID_ARGUMENT', message: 'assigneeId is required', details: { field: 'assigneeId' } };
  }
  if (raw.assigneeName != null && typeof raw.assigneeName !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'assigneeName must be a string', details: { field: 'assigneeName' } };
  }
  if (raw.note != null && typeof raw.note !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'note must be a string', details: { field: 'note' } };
  }
  if (raw.idempotencyKey != null && typeof raw.idempotencyKey !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a string', details: { field: 'idempotencyKey' } };
  }
  const assigneeName = typeof raw.assigneeName === 'string' ? raw.assigneeName.trim() : undefined;
  const note = typeof raw.note === 'string' ? raw.note.trim() : undefined;
  const idempotencyKey =
    typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.trim().length > 0
      ? raw.idempotencyKey.trim()
      : undefined;
  return {
    workOrderId: raw.workOrderId.trim(),
    assigneeId: raw.assigneeId.trim(),
    ...(assigneeName !== undefined ? { assigneeName } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  };
}

function toResponse(record: AssignmentRecord, idempotentReplay: boolean): MaintenanceAssignResponse {
  return {
    assignmentId: record.assignmentId,
    workOrderId: record.workOrderId,
    assigneeId: record.assigneeId,
    assigneeName: record.assigneeName,
    note: record.note,
    status: record.status,
    assignedAt: record.assignedAt,
    idempotentReplay,
  };
}

export async function assignMaintenance(
  deps: MaintenanceAssignDeps,
  input: unknown,
): Promise<MaintenanceAssignResult> {
  const validated = validateRequest(input);
  if (isMaintenanceAssignError(validated)) {
    return { ok: false, error: validated };
  }
  const req = validated;
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  try {
    if (req.idempotencyKey !== undefined) {
      const existing = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
      if (existing !== null) {
        if (existing.workOrderId !== req.workOrderId || existing.assigneeId !== req.assigneeId) {
          return {
            ok: false,
            error: {
              code: 'CONFLICT_IDEMPOTENCY',
              message: 'idempotencyKey already used for a different assignment',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return { ok: true, data: toResponse(existing, true) };
      }
    }

    const workOrder = await deps.repo.findWorkOrder(req.workOrderId);
    if (workOrder === null) {
      return {
        ok: false,
        error: { code: 'WORK_ORDER_NOT_FOUND', message: 'work order not found', details: { workOrderId: req.workOrderId } },
      };
    }
    if (workOrder.assigneeId !== null) {
      return {
        ok: false,
        error: {
          code: 'WORK_ORDER_ALREADY_ASSIGNED',
          message: 'work order already assigned',
          details: { workOrderId: req.workOrderId, assigneeId: workOrder.assigneeId },
        },
      };
    }

    const assignee = await deps.repo.findAssignee(req.assigneeId);
    if (assignee === null || !assignee.active) {
      return {
        ok: false,
        error: { code: 'ASSIGNEE_NOT_FOUND', message: 'assignee not found or inactive', details: { assigneeId: req.assigneeId } },
      };
    }

    const record: AssignmentRecord = {
      assignmentId: newId(),
      workOrderId: req.workOrderId,
      assigneeId: req.assigneeId,
      assigneeName: req.assigneeName ?? assignee.name,
      note: req.note ?? null,
      status: 'assigned',
      assignedAt: now().toISOString(),
      idempotencyKey: req.idempotencyKey ?? null,
    };

    await deps.repo.saveAssignment(record);
    await deps.repo.markWorkOrderAssigned(req.workOrderId, req.assigneeId);

    return { ok: true, data: toResponse(record, false) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export interface MaintenanceAssignHandler {
  (input: unknown): Promise<MaintenanceAssignResult>;
}

export function createMaintenanceAssignHandler(deps: MaintenanceAssignDeps): MaintenanceAssignHandler {
  return (input: unknown) => assignMaintenance(deps, input);
}

export const maintenanceAssignHandler = {
  apiId: 'maintenance.assign',
  handle: assignMaintenance,
};
