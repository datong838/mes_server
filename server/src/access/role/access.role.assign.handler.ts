/**
 * access.role.assign — assign a role to a subject (user) within a tenant scope.
 *
 * Layers are co-located in this file:
 *  - handler: input validation + orchestration
 *  - service: business rules (role existence, idempotency, duplicate assignment)
 *  - repo:    data access (in-memory implementation provided)
 */

import { randomUUID } from 'node:crypto';

export type ResultKind = 'created' | 'replayed';

export interface AssignRoleRequest {
  /** Idempotency key supplied by the caller. */
  idempotencyKey: string;
  /** Role identifier to assign. */
  roleId: string;
  /** Subject (user) identifier receiving the role. */
  subjectId: string;
  /** Optional tenant scope. */
  tenantId?: string;
  /** Optional actor performing the assignment. */
  assignedBy?: string;
}

export interface AssignRoleResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  assignmentId: string;
  roleId: string;
  subjectId: string;
  tenantId: string;
  assignedBy: string;
  assignedAt: string;
}

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'ROLE_NOT_FOUND'
  | 'ASSIGNMENT_EXISTS'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; data: AssignRoleResponse }
  | { ok: false; error: HandlerError };

export interface RoleRecord {
  roleId: string;
  tenantId: string;
  name: string;
}

export interface AssignmentRecord {
  assignmentId: string;
  roleId: string;
  subjectId: string;
  tenantId: string;
  assignedBy: string;
  assignedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: AssignRoleResponse;
}

export interface AccessRoleRepo {
  findRole(roleId: string, tenantId: string): RoleRecord | undefined;
  findAssignment(
    roleId: string,
    subjectId: string,
    tenantId: string,
  ): AssignmentRecord | undefined;
  insertAssignment(record: AssignmentRecord): void;
  getIdempotency(key: string): IdempotencyRecord | undefined;
  putIdempotency(key: string, record: IdempotencyRecord): void;
}

export function createInMemoryAccessRoleRepo(
  seedRoles: RoleRecord[] = [],
): AccessRoleRepo {
  const roles = new Map<string, RoleRecord>();
  for (const role of seedRoles) {
    roles.set(`${role.tenantId}::${role.roleId}`, role);
  }
  const assignments = new Map<string, AssignmentRecord>();
  const idempotency = new Map<string, IdempotencyRecord>();

  const assignmentKey = (
    roleId: string,
    subjectId: string,
    tenantId: string,
  ): string => `${tenantId}::${roleId}::${subjectId}`;

  return {
    findRole(roleId: string, tenantId: string): RoleRecord | undefined {
      return roles.get(`${tenantId}::${roleId}`);
    },
    findAssignment(
      roleId: string,
      subjectId: string,
      tenantId: string,
    ): AssignmentRecord | undefined {
      return assignments.get(assignmentKey(roleId, subjectId, tenantId));
    },
    insertAssignment(record: AssignmentRecord): void {
      assignments.set(
        assignmentKey(record.roleId, record.subjectId, record.tenantId),
        record,
      );
    },
    getIdempotency(key: string): IdempotencyRecord | undefined {
      return idempotency.get(key);
    },
    putIdempotency(key: string, record: IdempotencyRecord): void {
      idempotency.set(key, record);
    },
  };
}

export interface AssignRoleServiceDeps {
  repo: AccessRoleRepo;
  now?: () => Date;
  newId?: () => string;
}

export interface AssignRoleService {
  assign(input: AssignRoleRequest): HandlerResult;
}

const DEFAULT_TENANT = 'default';
const DEFAULT_ACTOR = 'system';

function fingerprint(input: AssignRoleRequest): string {
  return JSON.stringify([
    input.roleId,
    input.subjectId,
    input.tenantId ?? DEFAULT_TENANT,
    input.assignedBy ?? DEFAULT_ACTOR,
  ]);
}

export function createAssignRoleService(
  deps: AssignRoleServiceDeps,
): AssignRoleService {
  const now: () => Date = deps.now ?? (() => new Date());
  const newId: () => string = deps.newId ?? randomUUID;

  return {
    assign(input: AssignRoleRequest): HandlerResult {
      const tenantId = input.tenantId ?? DEFAULT_TENANT;
      const assignedBy = input.assignedBy ?? DEFAULT_ACTOR;
      const requestFingerprint = fingerprint(input);

      const existingIdem = deps.repo.getIdempotency(input.idempotencyKey);
      if (existingIdem !== undefined) {
        if (existingIdem.requestFingerprint !== requestFingerprint) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message:
                'Idempotency key was already used with a different payload',
              details: { idempotencyKey: input.idempotencyKey },
            },
          };
        }
        return {
          ok: true,
          data: { ...existingIdem.response, resultKind: 'replayed' },
        };
      }

      const role = deps.repo.findRole(input.roleId, tenantId);
      if (role === undefined) {
        return {
          ok: false,
          error: {
            code: 'ROLE_NOT_FOUND',
            message: `Role '${input.roleId}' not found in tenant '${tenantId}'`,
            details: { roleId: input.roleId, tenantId },
          },
        };
      }

      const existingAssignment = deps.repo.findAssignment(
        input.roleId,
        input.subjectId,
        tenantId,
      );
      if (existingAssignment !== undefined) {
        return {
          ok: false,
          error: {
            code: 'ASSIGNMENT_EXISTS',
            message: 'Subject already holds this role in the tenant',
            details: {
              roleId: input.roleId,
              subjectId: input.subjectId,
              tenantId,
              assignmentId: existingAssignment.assignmentId,
            },
          },
        };
      }

      const assignedAt = now().toISOString();
      const assignmentId = newId();
      const receiptId = newId();

      const record: AssignmentRecord = {
        assignmentId,
        roleId: input.roleId,
        subjectId: input.subjectId,
        tenantId,
        assignedBy,
        assignedAt,
      };
      deps.repo.insertAssignment(record);

      const response: AssignRoleResponse = {
        receiptId,
        idempotencyKey: input.idempotencyKey,
        resultKind: 'created',
        assignmentId,
        roleId: input.roleId,
        subjectId: input.subjectId,
        tenantId,
        assignedBy,
        assignedAt,
      };

      deps.repo.putIdempotency(input.idempotencyKey, {
        idempotencyKey: input.idempotencyKey,
        requestFingerprint,
        response,
      });

      return { ok: true, data: response };
    },
  };
}

export interface AssignRoleHandlerDeps {
  repo?: AccessRoleRepo;
  now?: () => Date;
  newId?: () => string;
}

export type AssignRoleHandler = (req: unknown) => HandlerResult;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult {
  const error: HandlerError = { code: 'INVALID_REQUEST', message };
  if (details !== undefined) {
    error.details = details;
  }
  return { ok: false, error };
}

function validate(req: unknown): HandlerResult | AssignRoleRequest {
  if (req === null || typeof req !== 'object') {
    return invalid('Request body must be an object');
  }
  const raw = req as Record<string, unknown>;

  if (!isNonEmptyString(raw.idempotencyKey)) {
    return invalid('idempotencyKey is required and must be a non-empty string', {
      field: 'idempotencyKey',
    });
  }
  if (!isNonEmptyString(raw.roleId)) {
    return invalid('roleId is required and must be a non-empty string', {
      field: 'roleId',
    });
  }
  if (!isNonEmptyString(raw.subjectId)) {
    return invalid('subjectId is required and must be a non-empty string', {
      field: 'subjectId',
    });
  }
  if (raw.tenantId !== undefined && !isNonEmptyString(raw.tenantId)) {
    return invalid('tenantId must be a non-empty string when provided', {
      field: 'tenantId',
    });
  }
  if (raw.assignedBy !== undefined && !isNonEmptyString(raw.assignedBy)) {
    return invalid('assignedBy must be a non-empty string when provided', {
      field: 'assignedBy',
    });
  }

  const parsed: AssignRoleRequest = {
    idempotencyKey: raw.idempotencyKey,
    roleId: raw.roleId,
    subjectId: raw.subjectId,
  };
  if (raw.tenantId !== undefined) {
    parsed.tenantId = raw.tenantId;
  }
  if (raw.assignedBy !== undefined) {
    parsed.assignedBy = raw.assignedBy;
  }
  return parsed;
}

export function createAssignRoleHandler(
  deps: AssignRoleHandlerDeps = {},
): AssignRoleHandler {
  const repo: AccessRoleRepo = deps.repo ?? createInMemoryAccessRoleRepo();
  const serviceDeps: AssignRoleServiceDeps = { repo };
  if (deps.now !== undefined) {
    serviceDeps.now = deps.now;
  }
  if (deps.newId !== undefined) {
    serviceDeps.newId = deps.newId;
  }
  const service = createAssignRoleService(serviceDeps);

  return (req: unknown): HandlerResult => {
    const validated = validate(req);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerResult;
    }
    return service.assign(validated as AssignRoleRequest);
  };
}

export const handler: AssignRoleHandler = createAssignRoleHandler();
export default handler;
