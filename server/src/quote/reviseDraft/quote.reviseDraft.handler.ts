import { createHash } from 'node:crypto';

/**
 * quote.reviseDraft
 * Module: M-quote, Domain: quote
 *
 * Revises an existing quote draft. Layered inside this file:
 *  - handler: input validation + orchestration + error codes
 *  - service: business rules (state machine, revision numbering)
 *  - repo:    data access (in-memory store standing in for the frozen DDL tables)
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type QuoteDraftStatus = 'draft' | 'revised' | 'locked';

export interface QuoteDraftLine {
  readonly lineId: string;
  readonly sku: string;
  readonly quantity: number;
  readonly unitPrice: number;
}

export interface QuoteDraftRecord {
  readonly draftId: string;
  readonly tenantId: string;
  readonly status: QuoteDraftStatus;
  readonly revision: number;
  readonly currency: string;
  readonly lines: readonly QuoteDraftLine[];
  readonly updatedAt: string;
  readonly requestFingerprint: string;
}

export interface ReviseDraftLineInput {
  readonly lineId: string;
  readonly sku: string;
  readonly quantity: number;
  readonly unitPrice: number;
}

export interface ReviseDraftRequest {
  readonly tenantId: string;
  readonly draftId: string;
  readonly expectedRevision: number;
  readonly currency?: string;
  readonly lines: readonly ReviseDraftLineInput[];
  readonly idempotencyKey: string;
}

export interface ReviseDraftResponse {
  readonly draftId: string;
  readonly revision: number;
  readonly status: QuoteDraftStatus;
  readonly currency: string;
  readonly lines: readonly QuoteDraftLine[];
  readonly updatedAt: string;
  readonly idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_REVISION'
  | 'DRAFT_LOCKED'
  | 'IDEMPOTENCY_MISMATCH';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult =
  | { readonly ok: true; readonly value: ReviseDraftResponse }
  | { readonly ok: false; readonly error: HandlerError };

// ---------------------------------------------------------------------------
// Repo (data access)
// ---------------------------------------------------------------------------

export interface QuoteDraftRepo {
  findById(tenantId: string, draftId: string): Promise<QuoteDraftRecord | undefined>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<QuoteDraftRecord | undefined>;
  save(record: QuoteDraftRecord, idempotencyKey: string): Promise<void>;
}

export class InMemoryQuoteDraftRepo implements QuoteDraftRepo {
  private readonly drafts = new Map<string, QuoteDraftRecord>();
  private readonly idempotency = new Map<string, string>();

  private static draftKey(tenantId: string, draftId: string): string {
    return `${tenantId}::${draftId}`;
  }

  private static idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findById(tenantId: string, draftId: string): Promise<QuoteDraftRecord | undefined> {
    return this.drafts.get(InMemoryQuoteDraftRepo.draftKey(tenantId, draftId));
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<QuoteDraftRecord | undefined> {
    const draftId = this.idempotency.get(InMemoryQuoteDraftRepo.idemKey(tenantId, idempotencyKey));
    if (draftId === undefined) {
      return undefined;
    }
    return this.drafts.get(InMemoryQuoteDraftRepo.draftKey(tenantId, draftId));
  }

  async save(record: QuoteDraftRecord, idempotencyKey: string): Promise<void> {
    this.drafts.set(InMemoryQuoteDraftRepo.draftKey(record.tenantId, record.draftId), record);
    this.idempotency.set(
      InMemoryQuoteDraftRepo.idemKey(record.tenantId, idempotencyKey),
      record.draftId,
    );
  }

  /** Test/seed helper. */
  async seed(record: QuoteDraftRecord): Promise<void> {
    this.drafts.set(InMemoryQuoteDraftRepo.draftKey(record.tenantId, record.draftId), record);
  }
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isCurrency(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value);
}

function fingerprint(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

// 校验器只返回失败态；写成 HandlerResult（含 ok:true 的响应分支）会导致
// validate* 的返回类型不兼容（6 处 TS2322）
function invalid(message: string, details?: Record<string, unknown>):
  { readonly ok: false; readonly error: HandlerError } {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, ...(details ? { details } : {}) } };
}

function validateRequest(input: unknown): { ok: true; value: ReviseDraftRequest } | { ok: false; error: HandlerError } {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw['tenantId'])) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' } };
  }
  if (!isNonEmptyString(raw['draftId'])) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' } };
  }
  if (!isNonNegativeInteger(raw['expectedRevision'])) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'expectedRevision must be a non-negative integer' },
    };
  }
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  if (raw['currency'] !== undefined && !isCurrency(raw['currency'])) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'currency must be a 3-letter uppercase code' },
    };
  }
  if (!Array.isArray(raw['lines']) || raw['lines'].length === 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'lines must be a non-empty array' } };
  }

  const seenLineIds = new Set<string>();
  const lines: ReviseDraftLineInput[] = [];
  for (let i = 0; i < raw['lines'].length; i += 1) {
    const entry = raw['lines'][i] as unknown;
    if (typeof entry !== 'object' || entry === null) {
      return invalid(`lines[${i}] must be an object`);
    }
    const line = entry as Record<string, unknown>;
    if (!isNonEmptyString(line['lineId'])) {
      return invalid(`lines[${i}].lineId is required`);
    }
    if (seenLineIds.has(line['lineId'])) {
      return invalid(`lines[${i}].lineId is duplicated`, { lineId: line['lineId'] });
    }
    seenLineIds.add(line['lineId']);
    if (!isNonEmptyString(line['sku'])) {
      return invalid(`lines[${i}].sku is required`);
    }
    if (!isPositiveInteger(line['quantity'])) {
      return invalid(`lines[${i}].quantity must be a positive integer`);
    }
    if (!isPositiveNumber(line['unitPrice'])) {
      return invalid(`lines[${i}].unitPrice must be a positive number`);
    }
    lines.push({
      lineId: line['lineId'],
      sku: line['sku'],
      quantity: line['quantity'],
      unitPrice: line['unitPrice'],
    });
  }

  return {
    ok: true,
    value: {
      tenantId: raw['tenantId'],
      draftId: raw['draftId'],
      expectedRevision: raw['expectedRevision'],
      ...(raw['currency'] !== undefined ? { currency: raw['currency'] as string } : {}),
      lines,
      idempotencyKey: raw['idempotencyKey'],
    },
  };
}

// ---------------------------------------------------------------------------
// Service (business logic)
// ---------------------------------------------------------------------------

export class ReviseDraftService {
  constructor(private readonly repo: QuoteDraftRepo) {}

  async revise(request: ReviseDraftRequest): Promise<HandlerResult> {
    const requestFingerprint = fingerprint({
      draftId: request.draftId,
      expectedRevision: request.expectedRevision,
      currency: request.currency ?? null,
      lines: request.lines,
    });

    // Idempotency: same key + same payload => replay previous result.
    const replay = await this.repo.findByIdempotencyKey(request.tenantId, request.idempotencyKey);
    if (replay !== undefined) {
      if (replay.requestFingerprint !== requestFingerprint) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_MISMATCH',
            message: 'idempotencyKey was already used with a different payload',
            details: { draftId: replay.draftId },
          },
        };
      }
      return { ok: true, value: toResponse(replay, true) };
    }

    const existing = await this.repo.findById(request.tenantId, request.draftId);
    if (existing === undefined) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'quote draft not found',
          details: { draftId: request.draftId },
        },
      };
    }

    if (existing.status === 'locked') {
      return {
        ok: false,
        error: {
          code: 'DRAFT_LOCKED',
          message: 'quote draft is locked and cannot be revised',
          details: { draftId: existing.draftId, revision: existing.revision },
        },
      };
    }

    if (existing.revision !== request.expectedRevision) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT_REVISION',
          message: 'expectedRevision does not match current revision',
          details: { expectedRevision: request.expectedRevision, currentRevision: existing.revision },
        },
      };
    }

    const nextRevision = existing.revision + 1;
    const updated: QuoteDraftRecord = {
      draftId: existing.draftId,
      tenantId: existing.tenantId,
      status: 'revised',
      revision: nextRevision,
      currency: request.currency ?? existing.currency,
      lines: request.lines.map((line) => ({
        lineId: line.lineId,
        sku: line.sku,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
      })),
      updatedAt: new Date().toISOString(),
      requestFingerprint,
    };

    await this.repo.save(updated, request.idempotencyKey);
    return { ok: true, value: toResponse(updated, false) };
  }
}

function toResponse(record: QuoteDraftRecord, idempotentReplay: boolean): ReviseDraftResponse {
  return {
    draftId: record.draftId,
    revision: record.revision,
    status: record.status,
    currency: record.currency,
    lines: record.lines,
    updatedAt: record.updatedAt,
    idempotentReplay,
  };
}

// ---------------------------------------------------------------------------
// Handler (validation + orchestration)
// ---------------------------------------------------------------------------

export interface ReviseDraftHandlerDeps {
  readonly repo?: QuoteDraftRepo;
}

export class ReviseDraftHandler {
  private readonly service: ReviseDraftService;

  constructor(deps: ReviseDraftHandlerDeps = {}) {
    this.service = new ReviseDraftService(deps.repo ?? new InMemoryQuoteDraftRepo());
  }

  async handle(input: unknown): Promise<HandlerResult> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    return this.service.revise(validated.value);
  }
}

export async function reviseDraft(
  input: unknown,
  deps: ReviseDraftHandlerDeps = {},
): Promise<HandlerResult> {
  const handler = new ReviseDraftHandler(deps);
  return handler.handle(input);
}
