import { randomUUID } from 'node:crypto';

export interface AcceptAssignmentRequest {
  assignmentId: string;
  technicianId: string;
  acceptedAt?: string;
  note?: string;
}

export interface AcceptAssignmentResult {
  assignmentId: string;
  technicianId: string;
  status: 'ACCEPTED';
  acceptedAt: string;
  note: string | null;
  idempotencyKey: string;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface AssignmentRecord {
  assignmentId: string;
  technicianId: string;
  status: 'PENDING' | 'ACCEPTED' | 'CANCELLED';
  acceptedAt: string | null;
  note: string | null;
  idempotencyKey: string | null;
}

export interface AssignmentRepo {
  findById(assignmentId: string): Promise<AssignmentRecord | null>;
  saveAccepted(
    assignmentId: string,
    technicianId: string,
    acceptedAt: string,
    note: string | null,
    idempotencyKey: string,
  ): Promise<AssignmentRecord>;
}

export interface HandlerDeps {
  repo: AssignmentRepo;
  newId?: () => string;
  now?: () => Date;
}

function isMoldError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function fail(code: HandlerErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  const error: HandlerError = details ? { code, message, details } : { code, message };
  return { ok: false, error };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isValidIsoDate(v: string): boolean {
  const t = Date.parse(v);
  return !Number.isNaN(t);
}

function validate(input: unknown): HandlerResult<AcceptAssignmentRequest> | AcceptAssignmentRequest {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.assignmentId)) {
    return fail('INVALID_ARGUMENT', 'assignmentId is required');
  }
  if (!isNonEmptyString(raw.technicianId)) {
    return fail('INVALID_ARGUMENT', 'technicianId is required');
  }
  if (raw.acceptedAt !== undefined && raw.acceptedAt !== null) {
    if (typeof raw.acceptedAt !== 'string' || !isValidIsoDate(raw.acceptedAt)) {
      return fail('INVALID_ARGUMENT', 'acceptedAt must be a valid ISO date string');
    }
  }
  if (raw.note !== undefined && raw.note !== null && typeof raw.note !== 'string') {
    return fail('INVALID_ARGUMENT', 'note must be a string');
  }
  const req: AcceptAssignmentRequest = {
    assignmentId: raw.assignmentId.trim(),
    technicianId: raw.technicianId.trim(),
  };
  if (typeof raw.acceptedAt === 'string') {
    req.acceptedAt = raw.acceptedAt;
  }
  if (typeof raw.note === 'string') {
    req.note = raw.note;
  }
  return req;
}

export async function acceptAssignment(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<AcceptAssignmentResult>> {
  const validated = validate(input);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as HandlerResult<AcceptAssignmentResult>;
  }
  const req = validated as AcceptAssignmentRequest;

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  try {
    const existing = await deps.repo.findById(req.assignmentId);
    if (existing === null) {
      return fail('NOT_FOUND', `assignment ${req.assignmentId} not found`);
    }
    if (existing.technicianId !== req.technicianId) {
      return fail('CONFLICT', 'assignment belongs to another technician', {
        assignmentId: existing.assignmentId,
      });
    }
    if (existing.status === 'CANCELLED') {
      return fail('CONFLICT', 'assignment is cancelled', { assignmentId: existing.assignmentId });
    }
    if (existing.status === 'ACCEPTED') {
      const result: AcceptAssignmentResult = {
        assignmentId: existing.assignmentId,
        technicianId: existing.technicianId,
        status: 'ACCEPTED',
        acceptedAt: existing.acceptedAt ?? now().toISOString(),
        note: existing.note,
        idempotencyKey: existing.idempotencyKey ?? newId(),
      };
      return { ok: true, data: result };
    }

    const acceptedAt = req.acceptedAt ?? now().toISOString();
    const note = req.note ?? null;
    const idempotencyKey = newId();
    const saved = await deps.repo.saveAccepted(
      req.assignmentId,
      req.technicianId,
      acceptedAt,
      note,
      idempotencyKey,
    );
    const result: AcceptAssignmentResult = {
      assignmentId: saved.assignmentId,
      technicianId: saved.technicianId,
      status: 'ACCEPTED',
      acceptedAt: saved.acceptedAt ?? acceptedAt,
      note: saved.note,
      idempotencyKey: saved.idempotencyKey ?? idempotencyKey,
    };
    return { ok: true, data: result };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL', message);
  }
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return isMoldError(v);
}
