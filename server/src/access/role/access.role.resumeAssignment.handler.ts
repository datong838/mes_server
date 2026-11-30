import { randomUUID } from 'node:crypto';

export type AssignmentStatus = 'active' | 'suspended' | 'revoked';

export interface AssignmentRecord {
  assignmentId: string;
  tenantId: string;
  roleId: string;
  subjectId: string;
  status: AssignmentStatus;
  updatedAt: string;
}

export interface ResumeAssignmentRequest {
  tenantId: string;
  assignmentId: string;
  idempotencyKey: string;
  reason?: string;
}

export interface ResumeAssignmentResponse {
  ok: boolean;
  code: string;
  message: string;
  receiptId?: string;
  idempotencyKey?: string;
  resultKind?: 'resumed' | 'already_active';
  assignment?: AssignmentRecord;
}

export interface IdempotencyEntry {
  fingerprint: string;
  response: ResumeAssignmentResponse;
}

export interface HandlerResult<T> {
  ok: boolean;
  code: string;
  message: string;
  data?: T;
}

export interface ResumeAssignmentResult {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'resumed' | 'already_active';
  assignment: AssignmentRecord;
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fingerprintOf(req: ResumeAssignmentRequest): string {
  return [req.tenantId, req.assignmentId, req.idempotencyKey, req.reason ?? ''].join('|');
}

export class AssignmentRepo {
  private readonly store = new Map<string, AssignmentRecord>();
  private readonly idempotency = new Map<string, IdempotencyEntry>();

  seed(record: AssignmentRecord): void {
    this.store.set(record.assignmentId, { ...record });
  }

  findById(tenantId: string, assignmentId: string): AssignmentRecord | undefined {
    const found = this.store.get(assignmentId);
    if (!found || found.tenantId !== tenantId) {
      return undefined;
    }
    return { ...found };
  }

  save(record: AssignmentRecord): AssignmentRecord {
    this.store.set(record.assignmentId, { ...record });
    return { ...record };
  }

  getIdempotency(tenantId: string, idempotencyKey: string): IdempotencyEntry | undefined {
    return this.idempotency.get(`${tenantId}::${idempotencyKey}`);
  }

  putIdempotency(tenantId: string, idempotencyKey: string, entry: IdempotencyEntry): void {
    this.idempotency.set(`${tenantId}::${idempotencyKey}`, entry);
  }
}

export class ResumeAssignmentService {
  constructor(
    private readonly repo: AssignmentRepo,
    private readonly newId: () => string = randomUUID,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  resume(req: ResumeAssignmentRequest): ResumeAssignmentResponse {
    const fingerprint = fingerprintOf(req);
    const existing = this.repo.getIdempotency(req.tenantId, req.idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey reused with different payload',
          idempotencyKey: req.idempotencyKey,
        };
      }
      return { ...existing.response };
    }

    const assignment = this.repo.findById(req.tenantId, req.assignmentId);
    if (!assignment) {
      return {
        ok: false,
        code: 'ASSIGNMENT_NOT_FOUND',
        message: `assignment ${req.assignmentId} not found`,
        idempotencyKey: req.idempotencyKey,
      };
    }

    if (assignment.status === 'revoked') {
      return {
        ok: false,
        code: 'ASSIGNMENT_REVOKED',
        message: 'revoked assignment cannot be resumed',
        idempotencyKey: req.idempotencyKey,
      };
    }

    let resultKind: 'resumed' | 'already_active';
    let updated: AssignmentRecord;
    if (assignment.status === 'active') {
      resultKind = 'already_active';
      updated = assignment;
    } else {
      resultKind = 'resumed';
      updated = this.repo.save({
        ...assignment,
        status: 'active',
        updatedAt: this.now(),
      });
    }

    const response: ResumeAssignmentResponse = {
      ok: true,
      code: 'OK',
      message: resultKind === 'resumed' ? 'assignment resumed' : 'assignment already active',
      receiptId: this.newId(),
      idempotencyKey: req.idempotencyKey,
      resultKind,
      assignment: updated,
    };

    this.repo.putIdempotency(req.tenantId, req.idempotencyKey, { fingerprint, response });
    return { ...response };
  }
}

export type ResumeAssignmentHandler = (
  req: ResumeAssignmentRequest,
) => Promise<HandlerResult<ResumeAssignmentResult>>;

function validate(req: unknown): HandlerResult<ResumeAssignmentResult> | ResumeAssignmentRequest {
  if (!isRecordLike(req)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const tenantId = req['tenantId'];
  const assignmentId = req['assignmentId'];
  const idempotencyKey = req['idempotencyKey'];
  const reason = req['reason'];

  if (typeof tenantId !== 'string' || tenantId.trim() === '') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (typeof assignmentId !== 'string' || assignmentId.trim() === '') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'assignmentId is required' };
  }
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (reason !== undefined && typeof reason !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason must be a string' };
  }

  const parsed: ResumeAssignmentRequest = {
    tenantId,
    assignmentId,
    idempotencyKey,
  };
  if (typeof reason === 'string') {
    parsed.reason = reason;
  }
  return parsed;
}

export function createResumeAssignmentHandler(repo: AssignmentRepo): ResumeAssignmentHandler {
  const service = new ResumeAssignmentService(repo);
  return async (req: ResumeAssignmentRequest): Promise<HandlerResult<ResumeAssignmentResult>> => {
    const validated = validate(req);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerResult<ResumeAssignmentResult>;
    }
    const input = validated as ResumeAssignmentRequest;
    const response = service.resume(input);
    if (!response.ok || !response.assignment || !response.receiptId || !response.resultKind) {
      return {
        ok: false,
        code: response.code,
        message: response.message,
      };
    }
    return {
      ok: true,
      code: response.code,
      message: response.message,
      data: {
        receiptId: response.receiptId,
        idempotencyKey: response.idempotencyKey ?? input.idempotencyKey,
        resultKind: response.resultKind,
        assignment: response.assignment,
      },
    };
  };
}

export const handler = createResumeAssignmentHandler(new AssignmentRepo());
