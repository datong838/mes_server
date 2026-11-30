import { randomUUID } from 'node:crypto';

export type ExemptionBasisStatus = 'draft' | 'active' | 'suspended';

export interface ExemptionBasisRecord {
  id: string;
  code: string;
  name: string;
  status: ExemptionBasisStatus;
  version: number;
  suspendedReason: string | null;
  updatedAt: string;
}

export interface ResumeRequest {
  id?: string;
  code?: string;
  idempotencyKey: string;
  operator?: string;
  remark?: string;
}

export interface ResumeResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'resumed' | 'replayed';
  record: ExemptionBasisRecord;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INVALID_STATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface ErrorResponse {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface SuccessResponse {
  ok: true;
  data: ResumeResponse;
}

export type HandlerResponse = SuccessResponse | ErrorResponse;

export interface ExemptionBasisRepo {
  findById(id: string): Promise<ExemptionBasisRecord | null>;
  findByCode(code: string): Promise<ExemptionBasisRecord | null>;
  save(record: ExemptionBasisRecord): Promise<void>;
  findReceipt(idempotencyKey: string): Promise<ResumeResponse | null>;
  saveReceipt(idempotencyKey: string, response: ResumeResponse): Promise<void>;
}

export class InMemoryExemptionBasisRepo implements ExemptionBasisRepo {
  private readonly records = new Map<string, ExemptionBasisRecord>();
  private readonly receipts = new Map<string, ResumeResponse>();

  constructor(seed: ExemptionBasisRecord[] = []) {
    for (const record of seed) {
      this.records.set(record.id, { ...record });
    }
  }

  async findById(id: string): Promise<ExemptionBasisRecord | null> {
    const found = this.records.get(id);
    return found ? { ...found } : null;
  }

  async findByCode(code: string): Promise<ExemptionBasisRecord | null> {
    for (const record of this.records.values()) {
      if (record.code === code) {
        return { ...record };
      }
    }
    return null;
  }

  async save(record: ExemptionBasisRecord): Promise<void> {
    this.records.set(record.id, { ...record });
  }

  async findReceipt(idempotencyKey: string): Promise<ResumeResponse | null> {
    const found = this.receipts.get(idempotencyKey);
    return found ? { ...found, record: { ...found.record } } : null;
  }

  async saveReceipt(idempotencyKey: string, response: ResumeResponse): Promise<void> {
    this.receipts.set(idempotencyKey, { ...response, record: { ...response.record } });
  }
}

function fail(code: ErrorCode, message: string): ErrorResponse {
  return { ok: false, code, message };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(req: unknown): { ok: true; value: ResumeRequest } | ErrorResponse {
  if (typeof req !== 'object' || req === null) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = req as Record<string, unknown>;
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required and must be a non-empty string');
  }
  const hasId = isNonEmptyString(raw['id']);
  const hasCode = isNonEmptyString(raw['code']);
  if (!hasId && !hasCode) {
    return fail('INVALID_ARGUMENT', 'either id or code is required');
  }
  if (raw['operator'] !== undefined && typeof raw['operator'] !== 'string') {
    return fail('INVALID_ARGUMENT', 'operator must be a string when provided');
  }
  if (raw['remark'] !== undefined && typeof raw['remark'] !== 'string') {
    return fail('INVALID_ARGUMENT', 'remark must be a string when provided');
  }
  const value: ResumeRequest = {
    idempotencyKey: raw['idempotencyKey'].trim(),
  };
  if (hasId) {
    value.id = (raw['id'] as string).trim();
  }
  if (hasCode) {
    value.code = (raw['code'] as string).trim();
  }
  if (typeof raw['operator'] === 'string') {
    value.operator = raw['operator'];
  }
  if (typeof raw['remark'] === 'string') {
    value.remark = raw['remark'];
  }
  return { ok: true, value };
}

export interface ResumeServiceDeps {
  repo: ExemptionBasisRepo;
  now?: () => Date;
  newReceiptId?: () => string;
}

export class ExemptionBasisResumeService {
  private readonly repo: ExemptionBasisRepo;
  private readonly now: () => Date;
  private readonly newReceiptId: () => string;

  constructor(deps: ResumeServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newReceiptId = deps.newReceiptId ?? (() => randomUUID());
  }

  async resume(req: ResumeRequest): Promise<HandlerResponse> {
    const existingReceipt = await this.repo.findReceipt(req.idempotencyKey);
    if (existingReceipt) {
      return {
        ok: true,
        data: {
          ...existingReceipt,
          resultKind: 'replayed',
          record: { ...existingReceipt.record },
        },
      };
    }

    const record = req.id
      ? await this.repo.findById(req.id)
      : await this.repo.findByCode(req.code as string);

    if (!record) {
      return fail('NOT_FOUND', 'exemption basis not found');
    }

    if (record.status === 'active') {
      return fail('INVALID_STATE', 'exemption basis is already active');
    }
    if (record.status !== 'suspended') {
      return fail('INVALID_STATE', `cannot resume exemption basis in status ${record.status}`);
    }

    const updated: ExemptionBasisRecord = {
      ...record,
      status: 'active',
      version: record.version + 1,
      suspendedReason: null,
      updatedAt: this.now().toISOString(),
    };
    await this.repo.save(updated);

    const response: ResumeResponse = {
      receiptId: this.newReceiptId(),
      idempotencyKey: req.idempotencyKey,
      resultKind: 'resumed',
      record: updated,
    };
    await this.repo.saveReceipt(req.idempotencyKey, response);
    return { ok: true, data: response };
  }
}

export interface HandlerDeps {
  repo?: ExemptionBasisRepo;
  service?: ExemptionBasisResumeService;
  now?: () => Date;
  newReceiptId?: () => string;
}

export function createResumeHandler(deps: HandlerDeps = {}) {
  const service =
    deps.service ??
    new ExemptionBasisResumeService({
      repo: deps.repo ?? new InMemoryExemptionBasisRepo(),
      now: deps.now,
      newReceiptId: deps.newReceiptId,
    });

  return async function handler(req: unknown): Promise<HandlerResponse> {
    const validated = validate(req);
    if ('ok' in validated && validated.ok === false) {
      return validated;
    }
    const value = (validated as { ok: true; value: ResumeRequest }).value;
    try {
      return await service.resume(value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INVALID_STATE', message);
    }
  };
}

export const handler = createResumeHandler();
