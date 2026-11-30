import { randomUUID } from 'node:crypto';

export type FreightDraftStatus = 'draft' | 'revised' | 'confirmed' | 'cancelled';

export interface FreightDraftLine {
  lineNo: number;
  description: string;
  quantity: number;
  unitPrice: number;
  currency: string;
}

export interface ReviseDraftRequest {
  draftId: string;
  expectedVersion: number;
  idempotencyKey: string;
  operatorId: string;
  remark?: string;
  lines: FreightDraftLine[];
}

export interface ReviseDraftResult {
  draftId: string;
  version: number;
  status: FreightDraftStatus;
  totalAmount: number;
  currency: string;
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revised' | 'replayed';
  revisedAt: string;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface FreightDraftRecord {
  draftId: string;
  version: number;
  status: FreightDraftStatus;
  operatorId: string;
  remark?: string;
  lines: FreightDraftLine[];
  totalAmount: number;
  currency: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  draftId: string;
  requestFingerprint: string;
  result: ReviseDraftResult;
}

export interface FreightDraftRepo {
  findById(draftId: string): Promise<FreightDraftRecord | null>;
  save(record: FreightDraftRecord): Promise<void>;
}

export interface IdempotencyRepo {
  find(idempotencyKey: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface ReviseDraftDeps {
  draftRepo: FreightDraftRepo;
  idempotencyRepo: IdempotencyRepo;
  newId?: () => string;
  now?: () => Date;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isPositiveInteger(v: unknown): v is number {
  return isFiniteNumber(v) && Number.isInteger(v) && v > 0;
}

function isNonNegativeInteger(v: unknown): v is number {
  return isFiniteNumber(v) && Number.isInteger(v) && v >= 0;
}

function validateLine(raw: unknown, index: number): FreightDraftLine | HandlerError {
  if (raw == null || typeof raw !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: `lines[${index}] must be an object` };
  }
  const line = raw as Record<string, unknown>;
  if (!isPositiveInteger(line.lineNo)) {
    return { code: 'INVALID_ARGUMENT', message: `lines[${index}].lineNo must be a positive integer` };
  }
  if (!isNonEmptyString(line.description)) {
    return { code: 'INVALID_ARGUMENT', message: `lines[${index}].description must be a non-empty string` };
  }
  if (!isFiniteNumber(line.quantity) || line.quantity <= 0) {
    return { code: 'INVALID_ARGUMENT', message: `lines[${index}].quantity must be a positive number` };
  }
  if (!isFiniteNumber(line.unitPrice) || line.unitPrice < 0) {
    return { code: 'INVALID_ARGUMENT', message: `lines[${index}].unitPrice must be a non-negative number` };
  }
  if (!isNonEmptyString(line.currency)) {
    return { code: 'INVALID_ARGUMENT', message: `lines[${index}].currency must be a non-empty string` };
  }
  return {
    lineNo: line.lineNo,
    description: line.description,
    quantity: line.quantity,
    unitPrice: line.unitPrice,
    currency: line.currency.toUpperCase(),
  };
}

function validateRequest(raw: unknown): ReviseDraftRequest | HandlerError {
  if (raw == null || typeof raw !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const body = raw as Record<string, unknown>;
  if (!isNonEmptyString(body.draftId)) {
    return { code: 'INVALID_ARGUMENT', message: 'draftId must be a non-empty string' };
  }
  if (!isNonNegativeInteger(body.expectedVersion)) {
    return { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a non-negative integer' };
  }
  if (!isNonEmptyString(body.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string' };
  }
  if (!isNonEmptyString(body.operatorId)) {
    return { code: 'INVALID_ARGUMENT', message: 'operatorId must be a non-empty string' };
  }
  if (body.remark !== undefined && typeof body.remark !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'remark must be a string when provided' };
  }
  if (!Array.isArray(body.lines) || body.lines.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'lines must be a non-empty array' };
  }
  const lines: FreightDraftLine[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < body.lines.length; i += 1) {
    const parsed = validateLine(body.lines[i], i);
    if (isHandlerError(parsed)) {
      return parsed;
    }
    if (seen.has(parsed.lineNo)) {
      return { code: 'INVALID_ARGUMENT', message: `duplicate lineNo ${parsed.lineNo}` };
    }
    seen.add(parsed.lineNo);
    lines.push(parsed);
  }
  const request: ReviseDraftRequest = {
    draftId: body.draftId,
    expectedVersion: body.expectedVersion,
    idempotencyKey: body.idempotencyKey,
    operatorId: body.operatorId,
    lines,
  };
  if (typeof body.remark === 'string') {
    request.remark = body.remark;
  }
  return request;
}

function fingerprint(req: ReviseDraftRequest): string {
  const normalized = {
    draftId: req.draftId,
    expectedVersion: req.expectedVersion,
    operatorId: req.operatorId,
    remark: req.remark ?? '',
    lines: [...req.lines]
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((l) => [l.lineNo, l.description, l.quantity, l.unitPrice, l.currency]),
  };
  return JSON.stringify(normalized);
}

function computeTotal(lines: FreightDraftLine[]): number {
  const total = lines.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0);
  return Math.round(total * 100) / 100;
}

function resolveCurrency(lines: FreightDraftLine[]): string {
  const currencies = new Set(lines.map((l) => l.currency));
  if (currencies.size !== 1) {
    return 'MIXED';
  }
  const first = lines[0];
  return first ? first.currency : 'MIXED';
}

export function createReviseDraftHandler(deps: ReviseDraftDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function reviseDraft(raw: unknown): Promise<HandlerResult<ReviseDraftResult>> {
    const validated = validateRequest(raw);
    if (isHandlerError(validated)) {
      return { ok: false, error: validated };
    }
    const req = validated;

    try {
      const existingIdem = await deps.idempotencyRepo.find(req.idempotencyKey);
      if (existingIdem) {
        if (existingIdem.requestFingerprint !== fingerprint(req)) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotencyKey reused with different payload',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return { ok: true, data: { ...existingIdem.result, resultKind: 'replayed' } };
      }

      const draft = await deps.draftRepo.findById(req.draftId);
      if (!draft) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: `freight draft ${req.draftId} not found`,
            details: { draftId: req.draftId },
          },
        };
      }
      if (draft.status === 'confirmed' || draft.status === 'cancelled') {
        return {
          ok: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: `freight draft ${req.draftId} is ${draft.status} and cannot be revised`,
            details: { draftId: req.draftId, status: draft.status },
          },
        };
      }
      if (draft.version !== req.expectedVersion) {
        return {
          ok: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: 'expectedVersion does not match current draft version',
            details: { expectedVersion: req.expectedVersion, currentVersion: draft.version },
          },
        };
      }

      const totalAmount = computeTotal(req.lines);
      const currency = resolveCurrency(req.lines);
      const revisedAt = now().toISOString();
      const nextVersion = draft.version + 1;

      const updated: FreightDraftRecord = {
        draftId: draft.draftId,
        version: nextVersion,
        status: 'revised',
        operatorId: req.operatorId,
        lines: req.lines,
        totalAmount,
        currency,
        updatedAt: revisedAt,
      };
      if (req.remark !== undefined) {
        updated.remark = req.remark;
      }

      await deps.draftRepo.save(updated);

      const result: ReviseDraftResult = {
        draftId: updated.draftId,
        version: updated.version,
        status: updated.status,
        totalAmount: updated.totalAmount,
        currency: updated.currency,
        receiptId: newId(),
        idempotencyKey: req.idempotencyKey,
        resultKind: 'revised',
        revisedAt,
      };

      await deps.idempotencyRepo.save({
        idempotencyKey: req.idempotencyKey,
        draftId: req.draftId,
        requestFingerprint: fingerprint(req),
        result,
      });

      return { ok: true, data: result };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export type ReviseDraftHandler = ReturnType<typeof createReviseDraftHandler>;
