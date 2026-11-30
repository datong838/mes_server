import { randomUUID } from 'node:crypto';

export type ResultKind = 'restricted' | 'unrestricted';

export interface RestrictRequest {
  contentId: string;
  actorId: string;
  reason: string;
  idempotencyKey?: string;
  restrict?: boolean;
}

export interface RestrictResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  contentId: string;
  restricted: boolean;
  reason: string;
  actorId: string;
  occurredAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CONTENT_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT';

export interface ErrorResponse {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface SuccessResponse {
  ok: true;
  data: RestrictResponse;
}

export type HandlerResponse = SuccessResponse | ErrorResponse;

export interface ContentRecord {
  contentId: string;
  restricted: boolean;
  updatedAt: string;
}

export interface RestrictRepo {
  findContent(contentId: string): Promise<ContentRecord | null>;
  saveRestriction(record: ContentRecord): Promise<void>;
  findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<RestrictResponse | null>;
  saveReceipt(receipt: RestrictResponse): Promise<void>;
}

export class InMemoryRestrictRepo implements RestrictRepo {
  private readonly contents = new Map<string, ContentRecord>();
  private readonly receipts = new Map<string, RestrictResponse>();

  constructor(seed: ContentRecord[] = []) {
    for (const record of seed) {
      this.contents.set(record.contentId, { ...record });
    }
  }

  async findContent(contentId: string): Promise<ContentRecord | null> {
    const found = this.contents.get(contentId);
    return found ? { ...found } : null;
  }

  async saveRestriction(record: ContentRecord): Promise<void> {
    this.contents.set(record.contentId, { ...record });
  }

  async findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<RestrictResponse | null> {
    const found = this.receipts.get(idempotencyKey);
    return found ? { ...found } : null;
  }

  async saveReceipt(receipt: RestrictResponse): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, { ...receipt });
  }
}

const MAX_REASON_LENGTH = 500;
const MAX_ID_LENGTH = 128;

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLength
  );
}

function fail(code: ErrorCode, message: string): ErrorResponse {
  return { ok: false, code, message };
}

export interface RestrictDeps {
  repo: RestrictRepo;
  now?: () => Date;
  generateId?: () => string;
}

export function createRestrictHandler(
  deps: RestrictDeps,
): (req: unknown) => Promise<HandlerResponse> {
  const now = deps.now ?? (() => new Date());
  const generateId = deps.generateId ?? (() => randomUUID());

  return async function restrictHandler(req: unknown): Promise<HandlerResponse> {
    if (typeof req !== 'object' || req === null) {
      return fail('INVALID_ARGUMENT', 'request body must be an object');
    }
    const body = req as Record<string, unknown>;

    if (!isNonEmptyString(body.contentId, MAX_ID_LENGTH)) {
      return fail('INVALID_ARGUMENT', 'contentId is required');
    }
    if (!isNonEmptyString(body.actorId, MAX_ID_LENGTH)) {
      return fail('INVALID_ARGUMENT', 'actorId is required');
    }
    if (!isNonEmptyString(body.reason, MAX_REASON_LENGTH)) {
      return fail('INVALID_ARGUMENT', 'reason is required');
    }
    if (
      body.idempotencyKey !== undefined &&
      !isNonEmptyString(body.idempotencyKey, MAX_ID_LENGTH)
    ) {
      return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string');
    }
    if (body.restrict !== undefined && typeof body.restrict !== 'boolean') {
      return fail('INVALID_ARGUMENT', 'restrict must be a boolean');
    }

    const contentId = body.contentId;
    const actorId = body.actorId;
    const reason = body.reason.trim();
    const idempotencyKey =
      typeof body.idempotencyKey === 'string'
        ? body.idempotencyKey
        : `restrict:${contentId}:${actorId}:${reason}`;
    const restrict = body.restrict ?? true;

    const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(
      idempotencyKey,
    );
    if (existingReceipt) {
      if (existingReceipt.contentId !== contentId) {
        return fail(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used for a different content',
        );
      }
      return { ok: true, data: existingReceipt };
    }

    const content = await deps.repo.findContent(contentId);
    if (!content) {
      return fail('CONTENT_NOT_FOUND', `content ${contentId} not found`);
    }

    const occurredAt = now().toISOString();
    await deps.repo.saveRestriction({
      contentId,
      restricted: restrict,
      updatedAt: occurredAt,
    });

    const receipt: RestrictResponse = {
      receiptId: generateId(),
      idempotencyKey,
      resultKind: restrict ? 'restricted' : 'unrestricted',
      contentId,
      restricted: restrict,
      reason,
      actorId,
      occurredAt,
    };
    await deps.repo.saveReceipt(receipt);

    return { ok: true, data: receipt };
  };
}
