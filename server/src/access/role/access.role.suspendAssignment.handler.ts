import { randomUUID } from 'node:crypto';

export type ResultKind = 'applied' | 'replayed';

export interface SuspendAssignmentRequest {
  readonly roleId: string;
  readonly assignmentId: string;
  readonly reason?: string;
  readonly idempotencyKey?: string;
}

export interface SuspendAssignmentResponse {
  readonly receiptId: string;
  readonly idempotencyKey: string;
  readonly resultKind: ResultKind;
  readonly roleId: string;
  readonly assignmentId: string;
  readonly status: 'suspended';
  readonly suspendedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ROLE_NOT_FOUND'
  | 'ASSIGNMENT_NOT_FOUND'
  | 'ASSIGNMENT_ROLE_MISMATCH'
  | 'ASSIGNMENT_ALREADY_SUSPENDED'
  | 'ROLE_ARCHIVED'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  readonly ok: false;
  readonly code: ErrorCode;
  readonly message: string;
}

export interface HandlerSuccess {
  readonly ok: true;
  readonly data: SuspendAssignmentResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface AssignmentRecord {
  readonly assignmentId: string;
  readonly roleId: string;
  status: 'active' | 'suspended';
  suspendedAt: string | null;
}

export interface RoleRecord {
  readonly roleId: string;
  readonly status: 'draft' | 'published' | 'archived';
}

export interface AccessRoleRepo {
  getRole(roleId: string): Promise<RoleRecord | null>;
  getAssignment(assignmentId: string): Promise<AssignmentRecord | null>;
  saveAssignment(record: AssignmentRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<SuspendAssignmentResponse | null>;
  put(key: string, value: SuspendAssignmentResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  readonly repo: AccessRoleRepo;
  readonly idempotency: IdempotencyStore;
  readonly clock: Clock;
  readonly newReceiptId: () => string;
}

export interface ParsedRequest {
  readonly roleId: string;
  readonly assignmentId: string;
  readonly reason?: string;
  readonly idempotencyKey: string;
}

export interface SuspendAssignmentService {
  suspend(req: ParsedRequest): Promise<HandlerResult>;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function parseRequest(input: unknown): HandlerResult | ParsedRequest {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.roleId)) {
    return fail('INVALID_ARGUMENT', 'roleId is required');
  }
  if (!isNonEmptyString(raw.assignmentId)) {
    return fail('INVALID_ARGUMENT', 'assignmentId is required');
  }
  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return fail('INVALID_ARGUMENT', 'reason must be a string when provided');
  }
  if (raw.idempotencyKey !== undefined && typeof raw.idempotencyKey !== 'string') {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a string when provided');
  }
  const idempotencyKey = isNonEmptyString(raw.idempotencyKey)
    ? raw.idempotencyKey
    : `suspend:${raw.roleId}:${raw.assignmentId}`;
  const parsed: ParsedRequest = {
    roleId: raw.roleId,
    assignmentId: raw.assignmentId,
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
    idempotencyKey,
  };
  return parsed;
}

function isParsedRequest(value: HandlerResult | ParsedRequest): value is ParsedRequest {
  return (value as { ok?: unknown }).ok !== false;
}

export function createSuspendAssignmentService(deps: HandlerDeps): SuspendAssignmentService {
  return {
    async suspend(req: ParsedRequest): Promise<HandlerResult> {
      const cached = await deps.idempotency.get(req.idempotencyKey);
      if (cached !== null) {
        return { ok: true, data: { ...cached, resultKind: 'replayed' } };
      }

      const role = await deps.repo.getRole(req.roleId);
      if (role === null) {
        return fail('ROLE_NOT_FOUND', `role ${req.roleId} not found`);
      }
      if (role.status === 'archived') {
        return fail('ROLE_ARCHIVED', `role ${req.roleId} is archived`);
      }

      const assignment = await deps.repo.getAssignment(req.assignmentId);
      if (assignment === null) {
        return fail('ASSIGNMENT_NOT_FOUND', `assignment ${req.assignmentId} not found`);
      }
      if (assignment.roleId !== req.roleId) {
        return fail(
          'ASSIGNMENT_ROLE_MISMATCH',
          `assignment ${req.assignmentId} does not belong to role ${req.roleId}`,
        );
      }
      if (assignment.status === 'suspended') {
        return fail(
          'ASSIGNMENT_ALREADY_SUSPENDED',
          `assignment ${req.assignmentId} is already suspended`,
        );
      }

      const suspendedAt = deps.clock.now().toISOString();
      const updated: AssignmentRecord = {
        assignmentId: assignment.assignmentId,
        roleId: assignment.roleId,
        status: 'suspended',
        suspendedAt,
      };
      await deps.repo.saveAssignment(updated);

      const response: SuspendAssignmentResponse = {
        receiptId: deps.newReceiptId(),
        idempotencyKey: req.idempotencyKey,
        resultKind: 'applied',
        roleId: req.roleId,
        assignmentId: req.assignmentId,
        status: 'suspended',
        suspendedAt,
      };
      await deps.idempotency.put(req.idempotencyKey, response);
      return { ok: true, data: response };
    },
  };
}

export function createSuspendAssignmentHandler(deps: HandlerDeps) {
  const service = createSuspendAssignmentService(deps);
  return async function handler(input: unknown): Promise<HandlerResult> {
    const validated = parseRequest(input);
    if (!isParsedRequest(validated)) {
      return validated;
    }
    try {
      return await service.suspend(validated);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export function createInMemoryDeps(seed?: {
  roles?: readonly RoleRecord[];
  assignments?: readonly AssignmentRecord[];
  now?: Date;
  newReceiptId?: () => string;
}): HandlerDeps {
  const roles = new Map<string, RoleRecord>();
  for (const role of seed?.roles ?? []) {
    roles.set(role.roleId, role);
  }
  const assignments = new Map<string, AssignmentRecord>();
  for (const assignment of seed?.assignments ?? []) {
    assignments.set(assignment.assignmentId, { ...assignment });
  }
  const idempotencyMap = new Map<string, SuspendAssignmentResponse>();
  const fixedNow = seed?.now ?? new Date('2024-01-01T00:00:00.000Z');
  const newReceiptId = seed?.newReceiptId ?? randomUUID;

  const repo: AccessRoleRepo = {
    async getRole(roleId: string): Promise<RoleRecord | null> {
      return roles.get(roleId) ?? null;
    },
    async getAssignment(assignmentId: string): Promise<AssignmentRecord | null> {
      const found = assignments.get(assignmentId);
      return found === undefined ? null : { ...found };
    },
    async saveAssignment(record: AssignmentRecord): Promise<void> {
      assignments.set(record.assignmentId, { ...record });
    },
  };

  const idempotency: IdempotencyStore = {
    async get(key: string): Promise<SuspendAssignmentResponse | null> {
      return idempotencyMap.get(key) ?? null;
    },
    async put(key: string, value: SuspendAssignmentResponse): Promise<void> {
      idempotencyMap.set(key, value);
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date(fixedNow.getTime());
    },
  };

  return { repo, idempotency, clock, newReceiptId };
}
