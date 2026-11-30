import { randomUUID } from 'node:crypto';

export type DeclineAssignmentRequest = {
  assignmentId: string;
  technicianId: string;
  reason: string;
  idempotencyKey: string;
};

export type DeclineAssignmentResponse = {
  assignmentId: string;
  status: 'DECLINED';
  declinedAt: string;
  reason: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'INTERNAL';

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ErrorCode; message: string } };

export type AssignmentRecord = {
  assignmentId: string;
  technicianId: string;
  status: 'ASSIGNED' | 'DECLINED' | 'COMPLETED' | 'CANCELLED';
  declinedAt: string | null;
  declineReason: string | null;
};

export type IdempotencyRecord = {
  idempotencyKey: string;
  assignmentId: string;
  response: DeclineAssignmentResponse;
};

export interface AssignmentRepo {
  findById(assignmentId: string): Promise<AssignmentRecord | null>;
  markDeclined(
    assignmentId: string,
    technicianId: string,
    reason: string,
    declinedAt: string,
  ): Promise<AssignmentRecord>;
}

export interface IdempotencyRepo {
  find(idempotencyKey: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export type DeclineAssignmentDeps = {
  assignmentRepo: AssignmentRepo;
  idempotencyRepo: IdempotencyRepo;
  now?: () => Date;
};

const MAX_REASON_LENGTH = 500;
const MIN_REASON_LENGTH = 3;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<DeclineAssignmentRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.assignmentId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'assignmentId is required' } };
  }
  if (!isNonEmptyString(raw.technicianId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'technicianId is required' } };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  if (typeof raw.reason !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'reason is required' } };
  }
  const reason = raw.reason.trim();
  if (reason.length < MIN_REASON_LENGTH) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: `reason must be at least ${MIN_REASON_LENGTH} characters` },
    };
  }
  if (reason.length > MAX_REASON_LENGTH) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: `reason must be at most ${MAX_REASON_LENGTH} characters` },
    };
  }

  return {
    ok: true,
    data: {
      assignmentId: raw.assignmentId.trim(),
      technicianId: raw.technicianId.trim(),
      reason,
      idempotencyKey: raw.idempotencyKey.trim(),
    },
  };
}

export async function declineAssignment(
  input: unknown,
  deps: DeclineAssignmentDeps,
): Promise<HandlerResult<DeclineAssignmentResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;

  try {
    const existing = await deps.idempotencyRepo.find(req.idempotencyKey);
    if (existing) {
      if (existing.assignmentId !== req.assignmentId) {
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'idempotencyKey already used for another assignment' },
        };
      }
      return { ok: true, data: existing.response };
    }

    const assignment = await deps.assignmentRepo.findById(req.assignmentId);
    if (!assignment) {
      return { ok: false, error: { code: 'NOT_FOUND', message: 'assignment not found' } };
    }
    if (assignment.technicianId !== req.technicianId) {
      return {
        ok: false,
        error: { code: 'FORBIDDEN', message: 'technician does not own this assignment' },
      };
    }
    if (assignment.status === 'DECLINED') {
      const response: DeclineAssignmentResponse = {
        assignmentId: assignment.assignmentId,
        status: 'DECLINED',
        declinedAt: assignment.declinedAt ?? (deps.now ? deps.now() : new Date()).toISOString(),
        reason: assignment.declineReason ?? req.reason,
      };
      await deps.idempotencyRepo.save({
        idempotencyKey: req.idempotencyKey,
        assignmentId: req.assignmentId,
        response,
      });
      return { ok: true, data: response };
    }
    if (assignment.status !== 'ASSIGNED') {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: `assignment in status ${assignment.status} cannot be declined` },
      };
    }

    const declinedAt = (deps.now ? deps.now() : new Date()).toISOString();
    const updated = await deps.assignmentRepo.markDeclined(
      req.assignmentId,
      req.technicianId,
      req.reason,
      declinedAt,
    );

    const response: DeclineAssignmentResponse = {
      assignmentId: updated.assignmentId,
      status: 'DECLINED',
      declinedAt: updated.declinedAt ?? declinedAt,
      reason: updated.declineReason ?? req.reason,
    };

    await deps.idempotencyRepo.save({
      idempotencyKey: req.idempotencyKey,
      assignmentId: req.assignmentId,
      response,
    });

    return { ok: true, data: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

export function createInMemoryDeps(seed: AssignmentRecord[] = []): DeclineAssignmentDeps {
  const assignments = new Map<string, AssignmentRecord>();
  for (const a of seed) {
    assignments.set(a.assignmentId, { ...a });
  }
  const idempotency = new Map<string, IdempotencyRecord>();

  const assignmentRepo: AssignmentRepo = {
    async findById(assignmentId: string): Promise<AssignmentRecord | null> {
      const found = assignments.get(assignmentId);
      return found ? { ...found } : null;
    },
    async markDeclined(
      assignmentId: string,
      technicianId: string,
      reason: string,
      declinedAt: string,
    ): Promise<AssignmentRecord> {
      const current = assignments.get(assignmentId);
      if (!current) {
        throw new Error('assignment not found');
      }
      if (current.technicianId !== technicianId) {
        throw new Error('technician mismatch');
      }
      const next: AssignmentRecord = {
        ...current,
        status: 'DECLINED',
        declinedAt,
        declineReason: reason,
      };
      assignments.set(assignmentId, next);
      return { ...next };
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async find(idempotencyKey: string): Promise<IdempotencyRecord | null> {
      const found = idempotency.get(idempotencyKey);
      return found ? { ...found, response: { ...found.response } } : null;
    },
    async save(record: IdempotencyRecord): Promise<void> {
      idempotency.set(record.idempotencyKey, { ...record, response: { ...record.response } });
    },
  };

  return { assignmentRepo, idempotencyRepo };
}

export function newIdempotencyKey(): string {
  return randomUUID();
}
