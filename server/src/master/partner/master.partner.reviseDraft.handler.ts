import { randomUUID } from 'node:crypto';

export type PartnerStatus = 'DRAFT' | 'ACTIVE' | 'INACTIVE';

export interface PartnerDraftRecord {
  partnerId: string;
  tenantId: string;
  name: string;
  code: string;
  status: PartnerStatus;
  revision: number;
  updatedAt: string;
}

export interface ReviseDraftRequest {
  tenantId: string;
  partnerId: string;
  idempotencyKey: string;
  expectedRevision: number;
  patch: {
    name?: string;
    code?: string;
    status?: PartnerStatus;
  };
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'REVISED' | 'REPLAYED';
  partner: PartnerDraftRecord;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface PartnerRepo {
  findById(tenantId: string, partnerId: string): Promise<PartnerDraftRecord | undefined>;
  save(record: PartnerDraftRecord): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<{ requestHash: string; response: ReviseDraftResponse } | undefined>;
  save(
    tenantId: string,
    idempotencyKey: string,
    requestHash: string,
    response: ReviseDraftResponse,
  ): Promise<void>;
}

export interface HandlerDeps {
  partnerRepo: PartnerRepo;
  receiptRepo: ReceiptRepo;
  now?: () => Date;
  newId?: () => string;
}

const PARTNER_STATUSES: readonly PartnerStatus[] = ['DRAFT', 'ACTIVE', 'INACTIVE'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function hashRequest(req: ReviseDraftRequest): string {
  return stableStringify({
    tenantId: req.tenantId,
    partnerId: req.partnerId,
    expectedRevision: req.expectedRevision,
    patch: req.patch,
  });
}

function validateRequest(raw: unknown): HandlerResult<ReviseDraftRequest> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request must be an object' } };
  }
  const { tenantId, partnerId, idempotencyKey, expectedRevision, patch } = raw;
  if (!isNonEmptyString(tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' } };
  }
  if (!isNonEmptyString(partnerId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'partnerId is required' } };
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'expectedRevision must be a non-negative integer' },
    };
  }
  if (!isPlainObject(patch)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must be an object' } };
  }
  const normalizedPatch: ReviseDraftRequest['patch'] = {};
  if (patch.name !== undefined) {
    if (!isNonEmptyString(patch.name)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.name must be a non-empty string' } };
    }
    normalizedPatch.name = patch.name.trim();
  }
  if (patch.code !== undefined) {
    if (!isNonEmptyString(patch.code)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch.code must be a non-empty string' } };
    }
    normalizedPatch.code = patch.code.trim();
  }
  if (patch.status !== undefined) {
    if (typeof patch.status !== 'string' || !PARTNER_STATUSES.includes(patch.status as PartnerStatus)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `patch.status must be one of ${PARTNER_STATUSES.join(', ')}`,
        },
      };
    }
    normalizedPatch.status = patch.status as PartnerStatus;
  }
  if (Object.keys(normalizedPatch).length === 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' } };
  }
  return {
    ok: true,
    value: {
      tenantId: tenantId.trim(),
      partnerId: partnerId.trim(),
      idempotencyKey: idempotencyKey.trim(),
      expectedRevision,
      patch: normalizedPatch,
    },
  };
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function reviseDraftHandler(raw: unknown): Promise<HandlerResult<ReviseDraftResponse>> {
    const validated = validateRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;
    const requestHash = hashRequest(req);

    try {
      const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
      if (existingReceipt) {
        if (existingReceipt.requestHash !== requestHash) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotencyKey already used with a different request payload',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return {
          ok: true,
          value: { ...existingReceipt.response, resultKind: 'REPLAYED' },
        };
      }

      const current = await deps.partnerRepo.findById(req.tenantId, req.partnerId);
      if (!current) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: 'partner draft not found',
            details: { partnerId: req.partnerId },
          },
        };
      }
      if (current.status !== 'DRAFT') {
        return {
          ok: false,
          error: {
            code: 'REVISION_CONFLICT',
            message: 'only DRAFT partners can be revised',
            details: { partnerId: req.partnerId, status: current.status },
          },
        };
      }
      if (current.revision !== req.expectedRevision) {
        return {
          ok: false,
          error: {
            code: 'REVISION_CONFLICT',
            message: 'expectedRevision does not match current revision',
            details: { expectedRevision: req.expectedRevision, currentRevision: current.revision },
          },
        };
      }

      const updated: PartnerDraftRecord = {
        ...current,
        name: req.patch.name ?? current.name,
        code: req.patch.code ?? current.code,
        status: req.patch.status ?? current.status,
        revision: current.revision + 1,
        updatedAt: now().toISOString(),
      };
      await deps.partnerRepo.save(updated);

      const response: ReviseDraftResponse = {
        receiptId: newId(),
        idempotencyKey: req.idempotencyKey,
        resultKind: 'REVISED',
        partner: updated,
      };
      await deps.receiptRepo.save(req.tenantId, req.idempotencyKey, requestHash, response);
      return { ok: true, value: response };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'unexpected error',
        },
      };
    }
  };
}

export interface InMemoryStore {
  partners: Map<string, PartnerDraftRecord>;
  receipts: Map<string, { requestHash: string; response: ReviseDraftResponse }>;
}

export function createInMemoryDeps(store?: Partial<InMemoryStore>): HandlerDeps & { store: InMemoryStore } {
  const fullStore: InMemoryStore = {
    partners: store?.partners ?? new Map<string, PartnerDraftRecord>(),
    receipts: store?.receipts ?? new Map<string, { requestHash: string; response: ReviseDraftResponse }>(),
  };
  const partnerKey = (tenantId: string, partnerId: string): string => `${tenantId}::${partnerId}`;
  const receiptKey = (tenantId: string, idempotencyKey: string): string => `${tenantId}::${idempotencyKey}`;
  return {
    store: fullStore,
    partnerRepo: {
      async findById(tenantId, partnerId) {
        return fullStore.partners.get(partnerKey(tenantId, partnerId));
      },
      async save(record) {
        fullStore.partners.set(partnerKey(record.tenantId, record.partnerId), record);
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(tenantId, idempotencyKey) {
        return fullStore.receipts.get(receiptKey(tenantId, idempotencyKey));
      },
      async save(tenantId, idempotencyKey, requestHash, response) {
        fullStore.receipts.set(receiptKey(tenantId, idempotencyKey), { requestHash, response });
      },
    },
  };
}
