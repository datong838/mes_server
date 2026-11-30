import { randomUUID } from 'node:crypto';

export type QualityCaseStatus = 'open' | 'in_progress' | 'closed';

export interface QualityCaseRecord {
  id: string;
  tenantId: string;
  status: QualityCaseStatus;
  closedAt: string | null;
  closedBy: string | null;
  closeRemark: string | null;
  version: number;
}

export interface CloseQualityCaseRequest {
  tenantId: string;
  caseId: string;
  operatorId: string;
  remark?: string;
  idempotencyKey: string;
}

export interface CloseQualityCaseResponse {
  caseId: string;
  status: QualityCaseStatus;
  closedAt: string;
  closedBy: string;
  closeRemark: string | null;
  version: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CASE_NOT_FOUND'
  | 'CASE_ALREADY_CLOSED'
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

export interface QualityCaseRepo {
  findById(tenantId: string, caseId: string): Promise<QualityCaseRecord | null>;
  save(record: QualityCaseRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(tenantId: string, key: string): Promise<CloseQualityCaseResponse | null>;
  put(tenantId: string, key: string, value: CloseQualityCaseResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: QualityCaseRepo;
  idempotency: IdempotencyStore;
  clock: Clock;
}

const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CASE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OPERATOR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const REMARK_MAX_LEN = 500;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): HandlerResult<CloseQualityCaseRequest> {
  if (!isPlainObject(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const { tenantId, caseId, operatorId, remark, idempotencyKey } = input;

  if (typeof tenantId !== 'string' || !TENANT_ID_RE.test(tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is invalid', details: { field: 'tenantId' } } };
  }
  if (typeof caseId !== 'string' || !CASE_ID_RE.test(caseId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'caseId is invalid', details: { field: 'caseId' } } };
  }
  if (typeof operatorId !== 'string' || !OPERATOR_ID_RE.test(operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is invalid', details: { field: 'operatorId' } } };
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid', details: { field: 'idempotencyKey' } } };
  }
  if (remark !== undefined && remark !== null) {
    if (typeof remark !== 'string') {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string', details: { field: 'remark' } } };
    }
    if (remark.length > REMARK_MAX_LEN) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark too long', details: { field: 'remark', maxLength: REMARK_MAX_LEN } } };
    }
  }

  const normalized: CloseQualityCaseRequest = {
    tenantId,
    caseId,
    operatorId,
    idempotencyKey,
  };
  if (typeof remark === 'string' && remark.trim().length > 0) {
    normalized.remark = remark.trim();
  }
  return { ok: true, data: normalized };
}

export class QualityCaseCloseService {
  constructor(private readonly deps: HandlerDeps) {}

  async close(input: unknown): Promise<HandlerResult<CloseQualityCaseResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.data;

    const replay = await this.deps.idempotency.get(req.tenantId, req.idempotencyKey);
    if (replay) {
      if (replay.caseId !== req.caseId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for a different case',
            details: { caseId: req.caseId, existingCaseId: replay.caseId },
          },
        };
      }
      return { ok: true, data: { ...replay, idempotentReplay: true } };
    }

    const record = await this.deps.repo.findById(req.tenantId, req.caseId);
    if (!record) {
      return { ok: false, error: { code: 'CASE_NOT_FOUND', message: 'quality case not found', details: { caseId: req.caseId } } };
    }
    if (record.status === 'closed') {
      return {
        ok: false,
        error: {
          code: 'CASE_ALREADY_CLOSED',
          message: 'quality case already closed',
          details: { caseId: req.caseId, closedAt: record.closedAt },
        },
      };
    }

    const closedAt = this.deps.clock.now().toISOString();
    const updated: QualityCaseRecord = {
      ...record,
      status: 'closed',
      closedAt,
      closedBy: req.operatorId,
      closeRemark: req.remark ?? null,
      version: record.version + 1,
    };
    await this.deps.repo.save(updated);

    const response: CloseQualityCaseResponse = {
      caseId: updated.id,
      status: updated.status,
      closedAt,
      closedBy: req.operatorId,
      closeRemark: updated.closeRemark,
      version: updated.version,
      idempotentReplay: false,
    };
    await this.deps.idempotency.put(req.tenantId, req.idempotencyKey, response);
    return { ok: true, data: response };
  }
}

export class InMemoryQualityCaseRepo implements QualityCaseRepo {
  private readonly store = new Map<string, QualityCaseRecord>();

  private key(tenantId: string, caseId: string): string {
    return `${tenantId}::${caseId}`;
  }

  seed(record: QualityCaseRecord): void {
    this.store.set(this.key(record.tenantId, record.id), { ...record });
  }

  async findById(tenantId: string, caseId: string): Promise<QualityCaseRecord | null> {
    const found = this.store.get(this.key(tenantId, caseId));
    return found ? { ...found } : null;
  }

  async save(record: QualityCaseRecord): Promise<void> {
    this.store.set(this.key(record.tenantId, record.id), { ...record });
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly store = new Map<string, CloseQualityCaseResponse>();

  private key(tenantId: string, key: string): string {
    return `${tenantId}::${key}`;
  }

  async get(tenantId: string, key: string): Promise<CloseQualityCaseResponse | null> {
    const found = this.store.get(this.key(tenantId, key));
    return found ? { ...found } : null;
  }

  async put(tenantId: string, key: string, value: CloseQualityCaseResponse): Promise<void> {
    this.store.set(this.key(tenantId, key), { ...value });
  }
}

export class FixedClock implements Clock {
  constructor(private readonly fixed: Date) {}
  now(): Date {
    return new Date(this.fixed.getTime());
  }
}

export function createQualityCaseCloseHandler(deps: HandlerDeps): (input: unknown) => Promise<HandlerResult<CloseQualityCaseResponse>> {
  const service = new QualityCaseCloseService(deps);
  return (input: unknown) => service.close(input);
}

export function newCaseId(): string {
  return randomUUID();
}
