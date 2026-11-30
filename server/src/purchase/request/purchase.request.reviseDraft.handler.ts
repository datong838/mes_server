import { randomUUID } from 'node:crypto';

/**
 * purchase.request.reviseDraft
 *
 * 修订采购申请草稿：仅允许对 DRAFT 状态的申请单做字段级修订，
 * 通过 idempotencyKey 保证重复提交幂等（同 key 返回首次结果）。
 */

export type PurchaseRequestStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

export interface PurchaseRequestLineInput {
  lineNo: number;
  materialCode: string;
  quantity: number;
  unit: string;
  remark?: string;
}

export interface ReviseDraftRequest {
  requestId: string;
  idempotencyKey: string;
  expectedVersion: number;
  applicantId?: string;
  departmentId?: string;
  remark?: string;
  lines?: PurchaseRequestLineInput[];
}

export interface PurchaseRequestLine {
  lineNo: number;
  materialCode: string;
  quantity: number;
  unit: string;
  remark?: string;
}

export interface PurchaseRequestRecord {
  requestId: string;
  status: PurchaseRequestStatus;
  version: number;
  applicantId: string;
  departmentId: string;
  remark: string;
  lines: PurchaseRequestLine[];
  updatedAt: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'REVISED' | 'REPLAYED';
  requestId: string;
  version: number;
  status: PurchaseRequestStatus;
  updatedAt: string;
}

export type PurchaseErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INVALID_STATUS'
  | 'IDEMPOTENCY_CONFLICT';

export interface PurchaseError {
  code: PurchaseErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: PurchaseError };

export function isPurchaseError<T>(v: T | PurchaseError): v is PurchaseError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

export interface PurchaseRequestRepo {
  findById(requestId: string): Promise<PurchaseRequestRecord | null>;
  save(record: PurchaseRequestRecord): Promise<void>;
  findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<{ requestId: string; response: ReviseDraftResponse } | null>;
  saveReceipt(
    idempotencyKey: string,
    requestId: string,
    response: ReviseDraftResponse,
  ): Promise<void>;
}

export interface HandlerDeps {
  repo: PurchaseRequestRepo;
  newId?: () => string;
  now?: () => Date;
}

export type ReviseDraftHandler = (
  req: unknown,
) => Promise<HandlerResult<ReviseDraftResponse>>;

function fail(code: PurchaseErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validateLine(raw: unknown, index: number): HandlerResult<PurchaseRequestLine> {
  if (raw == null || typeof raw !== 'object') {
    return fail('INVALID_ARGUMENT', `lines[${index}] must be an object`);
  }
  const line = raw as Record<string, unknown>;
  if (!isFiniteNumber(line.lineNo) || !Number.isInteger(line.lineNo) || line.lineNo <= 0) {
    return fail('INVALID_ARGUMENT', `lines[${index}].lineNo must be a positive integer`);
  }
  if (!isNonEmptyString(line.materialCode)) {
    return fail('INVALID_ARGUMENT', `lines[${index}].materialCode must be a non-empty string`);
  }
  if (!isFiniteNumber(line.quantity) || line.quantity <= 0) {
    return fail('INVALID_ARGUMENT', `lines[${index}].quantity must be a positive number`);
  }
  if (!isNonEmptyString(line.unit)) {
    return fail('INVALID_ARGUMENT', `lines[${index}].unit must be a non-empty string`);
  }
  if (line.remark !== undefined && typeof line.remark !== 'string') {
    return fail('INVALID_ARGUMENT', `lines[${index}].remark must be a string`);
  }
  const result: PurchaseRequestLine = {
    lineNo: line.lineNo,
    materialCode: line.materialCode.trim(),
    quantity: line.quantity,
    unit: line.unit.trim(),
  };
  if (typeof line.remark === 'string') {
    result.remark = line.remark;
  }
  return { ok: true, value: result };
}

function validateRequest(raw: unknown): HandlerResult<ReviseDraftRequest> {
  if (raw == null || typeof raw !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const body = raw as Record<string, unknown>;
  if (!isNonEmptyString(body.requestId)) {
    return fail('INVALID_ARGUMENT', 'requestId must be a non-empty string');
  }
  if (!isNonEmptyString(body.idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string');
  }
  if (!isFiniteNumber(body.expectedVersion) || !Number.isInteger(body.expectedVersion) || body.expectedVersion < 1) {
    return fail('INVALID_ARGUMENT', 'expectedVersion must be a positive integer');
  }
  if (body.applicantId !== undefined && !isNonEmptyString(body.applicantId)) {
    return fail('INVALID_ARGUMENT', 'applicantId must be a non-empty string when provided');
  }
  if (body.departmentId !== undefined && !isNonEmptyString(body.departmentId)) {
    return fail('INVALID_ARGUMENT', 'departmentId must be a non-empty string when provided');
  }
  if (body.remark !== undefined && typeof body.remark !== 'string') {
    return fail('INVALID_ARGUMENT', 'remark must be a string when provided');
  }

  const req: ReviseDraftRequest = {
    requestId: body.requestId.trim(),
    idempotencyKey: body.idempotencyKey.trim(),
    expectedVersion: body.expectedVersion,
  };
  if (typeof body.applicantId === 'string') {
    req.applicantId = body.applicantId.trim();
  }
  if (typeof body.departmentId === 'string') {
    req.departmentId = body.departmentId.trim();
  }
  if (typeof body.remark === 'string') {
    req.remark = body.remark;
  }

  if (body.lines !== undefined) {
    if (!Array.isArray(body.lines)) {
      return fail('INVALID_ARGUMENT', 'lines must be an array when provided');
    }
    if (body.lines.length === 0) {
      return fail('INVALID_ARGUMENT', 'lines must not be empty when provided');
    }
    const lines: PurchaseRequestLine[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < body.lines.length; i += 1) {
      const lineResult = validateLine(body.lines[i], i);
      if (!lineResult.ok) {
        return lineResult;
      }
      if (seen.has(lineResult.value.lineNo)) {
        return fail('INVALID_ARGUMENT', `duplicate lineNo ${lineResult.value.lineNo} in lines`);
      }
      seen.add(lineResult.value.lineNo);
      lines.push(lineResult.value);
    }
    req.lines = lines;
  }

  return { ok: true, value: req };
}

export function createReviseDraftHandler(deps: HandlerDeps): ReviseDraftHandler {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function reviseDraftHandler(req: unknown): Promise<HandlerResult<ReviseDraftResponse>> {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return validated;
    }
    const input = validated.value;

    const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(input.idempotencyKey);
    if (existingReceipt !== null) {
      if (existingReceipt.requestId !== input.requestId) {
        return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey already used for another request', {
          idempotencyKey: input.idempotencyKey,
          requestId: existingReceipt.requestId,
        });
      }
      return {
        ok: true,
        value: { ...existingReceipt.response, resultKind: 'REPLAYED' },
      };
    }

    const record = await deps.repo.findById(input.requestId);
    if (record === null) {
      return fail('NOT_FOUND', `purchase request ${input.requestId} not found`, {
        requestId: input.requestId,
      });
    }
    if (record.status !== 'DRAFT') {
      return fail('INVALID_STATUS', `purchase request ${input.requestId} is not in DRAFT status`, {
        requestId: input.requestId,
        status: record.status,
      });
    }
    if (record.version !== input.expectedVersion) {
      return fail('VERSION_CONFLICT', 'expectedVersion does not match current version', {
        requestId: input.requestId,
        expectedVersion: input.expectedVersion,
        currentVersion: record.version,
      });
    }

    const updatedAt = now().toISOString();
    const next: PurchaseRequestRecord = {
      requestId: record.requestId,
      status: record.status,
      version: record.version + 1,
      applicantId: input.applicantId ?? record.applicantId,
      departmentId: input.departmentId ?? record.departmentId,
      remark: input.remark ?? record.remark,
      lines: input.lines ?? record.lines,
      updatedAt,
    };

    await deps.repo.save(next);

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: input.idempotencyKey,
      resultKind: 'REVISED',
      requestId: next.requestId,
      version: next.version,
      status: next.status,
      updatedAt: next.updatedAt,
    };

    await deps.repo.saveReceipt(input.idempotencyKey, next.requestId, response);

    return { ok: true, value: response };
  };
}

export function createInMemoryPurchaseRequestRepo(
  seed: PurchaseRequestRecord[] = [],
): PurchaseRequestRepo {
  const records = new Map<string, PurchaseRequestRecord>();
  for (const item of seed) {
    records.set(item.requestId, { ...item, lines: item.lines.map((l) => ({ ...l })) });
  }
  const receipts = new Map<string, { requestId: string; response: ReviseDraftResponse }>();

  return {
    async findById(requestId: string): Promise<PurchaseRequestRecord | null> {
      const found = records.get(requestId);
      if (found === undefined) {
        return null;
      }
      return { ...found, lines: found.lines.map((l) => ({ ...l })) };
    },
    async save(record: PurchaseRequestRecord): Promise<void> {
      records.set(record.requestId, { ...record, lines: record.lines.map((l) => ({ ...l })) });
    },
    async findReceiptByIdempotencyKey(
      idempotencyKey: string,
    ): Promise<{ requestId: string; response: ReviseDraftResponse } | null> {
      const found = receipts.get(idempotencyKey);
      if (found === undefined) {
        return null;
      }
      return { requestId: found.requestId, response: { ...found.response } };
    },
    async saveReceipt(
      idempotencyKey: string,
      requestId: string,
      response: ReviseDraftResponse,
    ): Promise<void> {
      receipts.set(idempotencyKey, { requestId, response: { ...response } });
    },
  };
}
