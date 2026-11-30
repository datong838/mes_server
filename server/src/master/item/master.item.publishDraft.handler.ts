import { randomUUID } from 'node:crypto';

/**
 * master.item.publishDraft
 *
 * Publishes a previously created item draft. The draft is looked up through an
 * injectable repository so the handler stays testable and free of I/O. The
 * operation is idempotent: repeating the same idempotencyKey returns the same
 * receipt instead of publishing twice.
 */

export type PublishDraftStatus = 'PUBLISHED';

export interface ItemDraftRecord {
  draftId: string;
  tenantId: string;
  status: 'DRAFT' | 'PUBLISHED';
  version: number;
}

export interface PublishDraftRequest {
  draftId: string;
  tenantId: string;
  idempotencyKey: string;
  expectedVersion?: number;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'PUBLISHED' | 'ALREADY_PUBLISHED';
  draftId: string;
  version: number;
  status: PublishDraftStatus;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface DraftRepository {
  findById(draftId: string, tenantId: string): Promise<ItemDraftRecord | null>;
  markPublished(draftId: string, tenantId: string, nextVersion: number): Promise<ItemDraftRecord>;
}

export interface ReceiptRepository {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PublishDraftResponse | null>;
  save(tenantId: string, receipt: PublishDraftResponse): Promise<void>;
}

export interface PublishDraftDeps {
  drafts: DraftRepository;
  receipts: ReceiptRepository;
  now?: () => Date;
  newId?: () => string;
}

const IDEMPOTENCY_KEY_MAX = 128;
const ID_MAX = 128;

function isNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function validate(req: unknown): HandlerResult<PublishDraftRequest> {
  if (typeof req !== 'object' || req === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request must be an object' } };
  }
  const raw = req as Record<string, unknown>;
  if (!isNonEmptyString(raw.draftId, ID_MAX)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'draftId is required' } };
  }
  if (!isNonEmptyString(raw.tenantId, ID_MAX)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' } };
  }
  if (!isNonEmptyString(raw.idempotencyKey, IDEMPOTENCY_KEY_MAX)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' },
    };
  }
  let expectedVersion: number | undefined;
  if (raw.expectedVersion !== undefined) {
    if (
      typeof raw.expectedVersion !== 'number' ||
      !Number.isInteger(raw.expectedVersion) ||
      raw.expectedVersion < 0
    ) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a non-negative integer' },
      };
    }
    expectedVersion = raw.expectedVersion;
  }
  return {
    ok: true,
    value: {
      draftId: raw.draftId,
      tenantId: raw.tenantId,
      idempotencyKey: raw.idempotencyKey,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    },
  };
}

export async function publishDraft(
  req: unknown,
  deps: PublishDraftDeps,
): Promise<HandlerResult<PublishDraftResponse>> {
  const validated = validate(req);
  if (!validated.ok) {
    return validated;
  }
  const input = validated.value;

  const existing = await deps.receipts.findByIdempotencyKey(input.tenantId, input.idempotencyKey);
  if (existing) {
    if (existing.draftId !== input.draftId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different draft',
        },
      };
    }
    return { ok: true, value: { ...existing, resultKind: 'ALREADY_PUBLISHED' } };
  }

  const draft = await deps.drafts.findById(input.draftId, input.tenantId);
  if (!draft) {
    return { ok: false, error: { code: 'DRAFT_NOT_FOUND', message: 'draft not found' } };
  }
  if (input.expectedVersion !== undefined && draft.version !== input.expectedVersion) {
    return {
      ok: false,
      error: { code: 'VERSION_CONFLICT', message: 'draft version mismatch' },
    };
  }

  const newId = deps.newId ?? (() => randomUUID());

  if (draft.status === 'PUBLISHED') {
    const receipt: PublishDraftResponse = {
      receiptId: newId(),
      idempotencyKey: input.idempotencyKey,
      resultKind: 'ALREADY_PUBLISHED',
      draftId: draft.draftId,
      version: draft.version,
      status: 'PUBLISHED',
    };
    await deps.receipts.save(input.tenantId, receipt);
    return { ok: true, value: receipt };
  }

  const published = await deps.drafts.markPublished(
    draft.draftId,
    input.tenantId,
    draft.version + 1,
  );
  const receipt: PublishDraftResponse = {
    receiptId: newId(),
    idempotencyKey: input.idempotencyKey,
    resultKind: 'PUBLISHED',
    draftId: published.draftId,
    version: published.version,
    status: 'PUBLISHED',
  };
  await deps.receipts.save(input.tenantId, receipt);
  return { ok: true, value: receipt };
}

export function createPublishDraftHandler(deps: PublishDraftDeps) {
  return (req: unknown): Promise<HandlerResult<PublishDraftResponse>> => publishDraft(req, deps);
}

export const handler = publishDraft;
