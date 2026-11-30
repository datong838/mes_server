import { randomUUID } from 'node:crypto';

/**
 * master.warehouse.publishDraft
 *
 * Publishes a previously created warehouse draft. The draft is produced by
 * master.warehouse.createDraft (upstream dependency). This handler validates
 * the request, loads the draft from the repo, transitions it to PUBLISHED and
 * returns a receipt. Publishing is idempotent: re-publishing an already
 * published draft returns the original receipt instead of failing.
 */

export type PublishDraftStatus = 'DRAFT' | 'PUBLISHED';

export interface WarehouseDraftRecord {
  draftId: string;
  warehouseCode: string;
  name: string;
  status: PublishDraftStatus;
  version: number;
  publishedAt: string | null;
  receiptId: string | null;
}

export interface PublishDraftRequest {
  draftId: string;
  idempotencyKey: string;
  operatorId: string;
  expectedVersion?: number;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'PUBLISHED' | 'ALREADY_PUBLISHED';
  draftId: string;
  warehouseCode: string;
  version: number;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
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

/** Data-access layer (repo). */
export interface WarehouseDraftRepo {
  findById(draftId: string): Promise<WarehouseDraftRecord | null>;
  findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<PublishDraftResponse | null>;
  savePublished(
    record: WarehouseDraftRecord,
    receipt: PublishDraftResponse,
  ): Promise<void>;
}

/** In-memory repo used by tests and as a default wiring. */
export class InMemoryWarehouseDraftRepo implements WarehouseDraftRepo {
  private readonly drafts = new Map<string, WarehouseDraftRecord>();
  private readonly receipts = new Map<string, PublishDraftResponse>();

  constructor(seed: WarehouseDraftRecord[] = []) {
    for (const d of seed) {
      this.drafts.set(d.draftId, { ...d });
    }
  }

  async findById(draftId: string): Promise<WarehouseDraftRecord | null> {
    const found = this.drafts.get(draftId);
    return found ? { ...found } : null;
  }

  async findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<PublishDraftResponse | null> {
    const found = this.receipts.get(idempotencyKey);
    return found ? { ...found } : null;
  }

  async savePublished(
    record: WarehouseDraftRecord,
    receipt: PublishDraftResponse,
  ): Promise<void> {
    this.drafts.set(record.draftId, { ...record });
    this.receipts.set(receipt.idempotencyKey, { ...receipt });
  }
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(
  req: unknown,
): HandlerResult<PublishDraftRequest> {
  if (typeof req !== 'object' || req === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request must be an object' },
    };
  }
  const r = req as Record<string, unknown>;

  if (!isNonEmptyString(r['draftId']) || !ID_PATTERN.test(r['draftId'])) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'draftId is required and must match [A-Za-z0-9_-]{1,64}',
        details: { field: 'draftId' },
      },
    };
  }
  if (
    !isNonEmptyString(r['idempotencyKey']) ||
    !ID_PATTERN.test(r['idempotencyKey'])
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message:
          'idempotencyKey is required and must match [A-Za-z0-9_-]{1,64}',
        details: { field: 'idempotencyKey' },
      },
    };
  }
  if (!isNonEmptyString(r['operatorId'])) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'operatorId is required',
        details: { field: 'operatorId' },
      },
    };
  }
  const expectedVersion = r['expectedVersion'];
  if (
    expectedVersion !== undefined &&
    (typeof expectedVersion !== 'number' ||
      !Number.isInteger(expectedVersion) ||
      expectedVersion < 0)
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'expectedVersion must be a non-negative integer',
        details: { field: 'expectedVersion' },
      },
    };
  }

  const out: PublishDraftRequest = {
    draftId: r['draftId'],
    idempotencyKey: r['idempotencyKey'],
    operatorId: r['operatorId'],
  };
  if (typeof expectedVersion === 'number') {
    out.expectedVersion = expectedVersion;
  }
  return { ok: true, data: out };
}

/** Business layer. */
export class PublishDraftService {
  constructor(
    private readonly repo: WarehouseDraftRepo,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async publish(
    req: PublishDraftRequest,
  ): Promise<HandlerResult<PublishDraftResponse>> {
    const existingReceipt = await this.repo.findReceiptByIdempotencyKey(
      req.idempotencyKey,
    );
    if (existingReceipt) {
      if (existingReceipt.draftId !== req.draftId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message:
              'idempotencyKey already used for a different draft',
            details: {
              idempotencyKey: req.idempotencyKey,
              existingDraftId: existingReceipt.draftId,
            },
          },
        };
      }
      return {
        ok: true,
        data: { ...existingReceipt, resultKind: 'ALREADY_PUBLISHED' },
      };
    }

    const draft = await this.repo.findById(req.draftId);
    if (!draft) {
      return {
        ok: false,
        error: {
          code: 'DRAFT_NOT_FOUND',
          message: `warehouse draft not found: ${req.draftId}`,
          details: { draftId: req.draftId },
        },
      };
    }

    if (
      req.expectedVersion !== undefined &&
      req.expectedVersion !== draft.version
    ) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'draft version does not match expectedVersion',
          details: {
            expectedVersion: req.expectedVersion,
            actualVersion: draft.version,
          },
        },
      };
    }

    if (draft.status === 'PUBLISHED') {
      const publishedAt = draft.publishedAt ?? this.now().toISOString();
      const receipt: PublishDraftResponse = {
        receiptId: draft.receiptId ?? randomUUID(),
        idempotencyKey: req.idempotencyKey,
        resultKind: 'ALREADY_PUBLISHED',
        draftId: draft.draftId,
        warehouseCode: draft.warehouseCode,
        version: draft.version,
        publishedAt,
      };
      await this.repo.savePublished(
        { ...draft, receiptId: receipt.receiptId, publishedAt },
        receipt,
      );
      return { ok: true, data: receipt };
    }

    const publishedAt = this.now().toISOString();
    const receipt: PublishDraftResponse = {
      receiptId: randomUUID(),
      idempotencyKey: req.idempotencyKey,
      resultKind: 'PUBLISHED',
      draftId: draft.draftId,
      warehouseCode: draft.warehouseCode,
      version: draft.version + 1,
      publishedAt,
    };
    const updated: WarehouseDraftRecord = {
      ...draft,
      status: 'PUBLISHED',
      version: draft.version + 1,
      publishedAt,
      receiptId: receipt.receiptId,
    };
    await this.repo.savePublished(updated, receipt);
    return { ok: true, data: receipt };
  }
}

/** Handler layer: validation + orchestration. */
export function createPublishDraftHandler(
  repo: WarehouseDraftRepo,
  now?: () => Date,
): (req: unknown) => Promise<HandlerResult<PublishDraftResponse>> {
  const service = new PublishDraftService(repo, now);
  return async (req: unknown) => {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await service.publish(validated.data);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'unknown error',
        },
      };
    }
  };
}

export const handler = createPublishDraftHandler(
  new InMemoryWarehouseDraftRepo(),
);

export default handler;
