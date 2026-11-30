import { randomUUID } from 'node:crypto';

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ASSIGNMENT_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface RevokeAssignmentRequest {
  tenantId: string;
  assignmentId: string;
  operatorId: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface AssignmentRecord {
  assignmentId: string;
  tenantId: string;
  subjectId: string;
  roleId: string;
  status: 'active' | 'revoked';
  revokedAt?: string;
  revokedBy?: string;
  revokeReason?: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  key: string;
  requestFingerprint: string;
  response: RevokeAssignmentResponse;
  createdAt: string;
}

export interface RevokeAssignmentResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revoked' | 'already_revoked';
  assignment: AssignmentRecord;
}

export interface RevokeAssignmentStore {
  getAssignment(tenantId: string, assignmentId: string): Promise<AssignmentRecord | undefined>;
  saveAssignment(record: AssignmentRecord): Promise<void>;
  getIdempotency(key: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryRevokeAssignmentStore implements RevokeAssignmentStore {
  private readonly assignments = new Map<string, AssignmentRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  private static assignmentKey(tenantId: string, assignmentId: string): string {
    return `${tenantId}::${assignmentId}`;
  }

  async getAssignment(tenantId: string, assignmentId: string): Promise<AssignmentRecord | undefined> {
    return this.assignments.get(InMemoryRevokeAssignmentStore.assignmentKey(tenantId, assignmentId));
  }

  async saveAssignment(record: AssignmentRecord): Promise<void> {
    this.assignments.set(
      InMemoryRevokeAssignmentStore.assignmentKey(record.tenantId, record.assignmentId),
      record,
    );
  }

  async getIdempotency(key: string): Promise<IdempotencyRecord | undefined> {
    return this.idempotency.get(key);
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.key, record);
  }
}

export const defaultStore: RevokeAssignmentStore = new InMemoryRevokeAssignmentStore();

export interface RevokeAssignmentDeps {
  store?: RevokeAssignmentStore;
  newId?: () => string;
  now?: () => string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fingerprint(req: RevokeAssignmentRequest): string {
  return JSON.stringify([
    req.tenantId,
    req.assignmentId,
    req.operatorId,
    req.reason ?? '',
  ]);
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<RevokeAssignmentResponse> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, ...(details ? { details } : {}) } };
}

function validate(
  req: RevokeAssignmentRequest,
): HandlerResult<RevokeAssignmentResponse> | RevokeAssignmentRequest {
  if (req == null || typeof req !== 'object') {
    return invalid('request body is required');
  }
  if (!isNonEmptyString(req.tenantId)) {
    return invalid('tenantId is required', { field: 'tenantId' });
  }
  if (!isNonEmptyString(req.assignmentId)) {
    return invalid('assignmentId is required', { field: 'assignmentId' });
  }
  if (!isNonEmptyString(req.operatorId)) {
    return invalid('operatorId is required', { field: 'operatorId' });
  }
  if (req.reason !== undefined && typeof req.reason !== 'string') {
    return invalid('reason must be a string', { field: 'reason' });
  }
  if (req.idempotencyKey !== undefined && !isNonEmptyString(req.idempotencyKey)) {
    return invalid('idempotencyKey must be a non-empty string', { field: 'idempotencyKey' });
  }
  return req;
}

export type RevokeAssignmentHandler = (
  req: RevokeAssignmentRequest,
) => Promise<HandlerResult<RevokeAssignmentResponse>>;

export function createRevokeAssignmentHandler(deps: RevokeAssignmentDeps = {}): RevokeAssignmentHandler {
  const store: RevokeAssignmentStore = deps.store ?? defaultStore;
  const newId: () => string = deps.newId ?? randomUUID;
  const now: () => string = deps.now ?? (() => new Date().toISOString());

  return async function revokeAssignment(
    req: RevokeAssignmentRequest,
  ): Promise<HandlerResult<RevokeAssignmentResponse>> {
    const validated = validate(req);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerResult<RevokeAssignmentResponse>;
    }
    const input = validated as RevokeAssignmentRequest;

    const idempotencyKey = input.idempotencyKey ?? newId();
    const requestFingerprint = fingerprint(input);

    try {
      const existingIdem = await store.getIdempotency(idempotencyKey);
      if (existingIdem) {
        if (existingIdem.requestFingerprint !== requestFingerprint) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotencyKey reused with different request payload',
              details: { idempotencyKey },
            },
          };
        }
        return { ok: true, data: existingIdem.response };
      }

      const assignment = await store.getAssignment(input.tenantId, input.assignmentId);
      if (!assignment) {
        return {
          ok: false,
          error: {
            code: 'ASSIGNMENT_NOT_FOUND',
            message: 'assignment not found',
            details: { tenantId: input.tenantId, assignmentId: input.assignmentId },
          },
        };
      }

      const timestamp = now();
      let resultKind: RevokeAssignmentResponse['resultKind'];
      let updated: AssignmentRecord;

      if (assignment.status === 'revoked') {
        resultKind = 'already_revoked';
        updated = assignment;
      } else {
        resultKind = 'revoked';
        updated = {
          ...assignment,
          status: 'revoked',
          revokedAt: timestamp,
          revokedBy: input.operatorId,
          ...(input.reason !== undefined ? { revokeReason: input.reason } : {}),
          updatedAt: timestamp,
        };
        await store.saveAssignment(updated);
      }

      const response: RevokeAssignmentResponse = {
        receiptId: newId(),
        idempotencyKey,
        resultKind,
        assignment: updated,
      };

      await store.saveIdempotency({
        key: idempotencyKey,
        requestFingerprint,
        response,
        createdAt: timestamp,
      });

      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message },
      };
    }
  };
}

export const handler: RevokeAssignmentHandler = createRevokeAssignmentHandler();
