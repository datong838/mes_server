import { randomUUID } from 'node:crypto';

/**
 * content.access.publish
 *
 * Publishes a previously created draft. The draft is looked up through an
 * injectable repository so the handler stays testable and free of I/O.
 *
 * Error codes:
 *  - INVALID_ARGUMENT   : malformed request payload
 *  - NOT_FOUND          : draft does not exist
 *  - CONFLICT           : draft already published (idempotent replay returns ok)
 *  - INTERNAL           : unexpected repository failure
 */

export type PublishResultKind = 'published' | 'already_published';

export interface PublishRequest {
  draftId: string;
  idempotencyKey: string;
  publishedBy?: string;
}

export interface PublishResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: PublishResultKind;
  draftId: string;
  publishedAt: string;
}

export interface DraftRecord {
  id: string;
  status: 'draft' | 'published';
  publishedAt?: string;
}

export interface PublishReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  resultKind: PublishResultKind;
  publishedAt: string;
}

export interface PublishRepo {
  findDraft(draftId: string): Promise<DraftRecord | null>;
  findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<PublishReceiptRecord | null>;
  markPublished(draftId: string, publishedAt: string): Promise<void>;
  saveReceipt(receipt: PublishReceiptRecord): Promise<void>;
}

export type PublishErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface PublishError {
  ok: false;
  code: PublishErrorCode;
  message: string;
}

export interface PublishSuccess {
  ok: true;
  data: PublishResponse;
}

export type PublishHandlerResponse = PublishSuccess | PublishError;

export interface PublishHandlerDeps {
  repo: PublishRepo;
  now?: () => Date;
  newId?: () => string;
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const DRAFT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown):
  | { ok: true; value: PublishRequest }
  | PublishError {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'request body must be an object',
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.draftId)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'draftId is required and must be a non-empty string',
    };
  }
  if (!DRAFT_ID_PATTERN.test(raw.draftId)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'draftId contains illegal characters',
    };
  }

  if (!isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'idempotencyKey is required and must be a non-empty string',
    };
  }
  if (!IDEMPOTENCY_KEY_PATTERN.test(raw.idempotencyKey)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'idempotencyKey must be 8-128 chars of [A-Za-z0-9._:-]',
    };
  }

  if (raw.publishedBy !== undefined && !isNonEmptyString(raw.publishedBy)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'publishedBy must be a non-empty string when provided',
    };
  }

  const value: PublishRequest = {
    draftId: raw.draftId,
    idempotencyKey: raw.idempotencyKey,
  };
  if (isNonEmptyString(raw.publishedBy)) {
    value.publishedBy = raw.publishedBy;
  }
  return { ok: true, value };
}

export function createPublishHandler(
  deps: PublishHandlerDeps,
): (req: unknown) => Promise<PublishHandlerResponse> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function handler(req: unknown): Promise<PublishHandlerResponse> {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return validated;
    }
    const request = validated.value;

    try {
      // Idempotency: replay of a known key returns the original receipt.
      const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(
        request.idempotencyKey,
      );
      if (existingReceipt) {
        if (existingReceipt.draftId !== request.draftId) {
          return {
            ok: false,
            code: 'CONFLICT',
            message:
              'idempotencyKey already used for a different draft',
          };
        }
        return {
          ok: true,
          data: {
            receiptId: existingReceipt.receiptId,
            idempotencyKey: existingReceipt.idempotencyKey,
            resultKind: existingReceipt.resultKind,
            draftId: existingReceipt.draftId,
            publishedAt: existingReceipt.publishedAt,
          },
        };
      }

      const draft = await deps.repo.findDraft(request.draftId);
      if (!draft) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: `draft ${request.draftId} not found`,
        };
      }

      const publishedAt = now().toISOString();
      let resultKind: PublishResultKind;

      if (draft.status === 'published') {
        resultKind = 'already_published';
      } else {
        await deps.repo.markPublished(draft.id, publishedAt);
        resultKind = 'published';
      }

      const receipt: PublishReceiptRecord = {
        receiptId: newId(),
        idempotencyKey: request.idempotencyKey,
        draftId: draft.id,
        resultKind,
        publishedAt: draft.publishedAt ?? publishedAt,
      };
      await deps.repo.saveReceipt(receipt);

      return {
        ok: true,
        data: {
          receiptId: receipt.receiptId,
          idempotencyKey: receipt.idempotencyKey,
          resultKind: receipt.resultKind,
          draftId: receipt.draftId,
          publishedAt: receipt.publishedAt,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return {
        ok: false,
        code: 'INTERNAL',
        message: `publish failed: ${message}`,
      };
    }
  };
}

export const handler = createPublishHandler({
  repo: {
    async findDraft(): Promise<DraftRecord | null> {
      throw new Error('publish repo not wired');
    },
    async findReceiptByIdempotencyKey(): Promise<PublishReceiptRecord | null> {
      throw new Error('publish repo not wired');
    },
    async markPublished(): Promise<void> {
      throw new Error('publish repo not wired');
    },
    async saveReceipt(): Promise<void> {
      throw new Error('publish repo not wired');
    },
  },
});
