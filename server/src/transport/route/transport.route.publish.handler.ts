import { randomUUID } from 'node:crypto';

export interface PublishRouteRequest {
  routeId: string;
  draftId: string;
  operatorId: string;
  idempotencyKey?: string;
  effectiveFrom?: string;
  note?: string;
}

export interface PublishRouteResult {
  receiptId: string;
  routeId: string;
  draftId: string;
  idempotencyKey: string;
  resultKind: 'published';
  status: 'PUBLISHED';
  publishedAt: string;
  effectiveFrom: string;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface RouteDraftRecord {
  draftId: string;
  routeId: string;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  version: number;
}

export interface PublishReceiptRecord {
  receiptId: string;
  routeId: string;
  draftId: string;
  idempotencyKey: string;
  resultKind: 'published';
  status: 'PUBLISHED';
  publishedAt: string;
  effectiveFrom: string;
}

export interface TransportRoutePublishRepo {
  findDraft(draftId: string): Promise<RouteDraftRecord | null>;
  findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<PublishReceiptRecord | null>;
  markDraftPublished(draftId: string): Promise<void>;
  saveReceipt(receipt: PublishReceiptRecord): Promise<void>;
}

export interface TransportRoutePublishDeps {
  repo: TransportRoutePublishRepo;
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

function isValidIsoDate(v: string): boolean {
  const t = Date.parse(v);
  return !Number.isNaN(t);
}

function invalid(message: string, details?: Record<string, unknown>): HandlerError {
  return { code: 'INVALID_ARGUMENT', message, details };
}

function validate(
  req: PublishRouteRequest,
): HandlerError | PublishRouteRequest {
  if (req == null || typeof req !== 'object') {
    return invalid('request body is required');
  }
  if (!isNonEmptyString(req.routeId)) {
    return invalid('routeId is required');
  }
  if (!isNonEmptyString(req.draftId)) {
    return invalid('draftId is required');
  }
  if (!isNonEmptyString(req.operatorId)) {
    return invalid('operatorId is required');
  }
  if (req.idempotencyKey != null && !isNonEmptyString(req.idempotencyKey)) {
    return invalid('idempotencyKey must be a non-empty string when provided');
  }
  if (req.effectiveFrom != null && !isValidIsoDate(req.effectiveFrom)) {
    return invalid('effectiveFrom must be a valid ISO date string');
  }
  if (req.note != null && typeof req.note !== 'string') {
    return invalid('note must be a string when provided');
  }
  return req;
}

export function createTransportRoutePublishHandler(
  deps: TransportRoutePublishDeps,
) {
  const newId: () => string = deps.newId ?? randomUUID;
  const now: () => Date = deps.now ?? (() => new Date());

  return async function publishRoute(
    req: PublishRouteRequest,
  ): Promise<HandlerResult<PublishRouteResult>> {
    const validated = validate(req);
    if (isHandlerError(validated)) {
      return { ok: false, error: validated };
    }

    const idempotencyKey =
      validated.idempotencyKey ?? `route-publish:${validated.draftId}`;

    try {
      const existing = await deps.repo.findReceiptByIdempotencyKey(idempotencyKey);
      if (existing) {
        return {
          ok: true,
          data: {
            receiptId: existing.receiptId,
            routeId: existing.routeId,
            draftId: existing.draftId,
            idempotencyKey: existing.idempotencyKey,
            resultKind: existing.resultKind,
            status: existing.status,
            publishedAt: existing.publishedAt,
            effectiveFrom: existing.effectiveFrom,
          },
        };
      }

      const draft = await deps.repo.findDraft(validated.draftId);
      if (!draft) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: `draft ${validated.draftId} not found`,
            details: { draftId: validated.draftId },
          },
        };
      }
      if (draft.routeId !== validated.routeId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'draft does not belong to the given routeId',
            details: { draftId: draft.draftId, routeId: validated.routeId },
          },
        };
      }
      if (draft.status === 'PUBLISHED') {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'draft already published',
            details: { draftId: draft.draftId },
          },
        };
      }
      if (draft.status !== 'DRAFT') {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: `draft in status ${draft.status} cannot be published`,
            details: { draftId: draft.draftId, status: draft.status },
          },
        };
      }

      const publishedAt = now().toISOString();
      const effectiveFrom = validated.effectiveFrom ?? publishedAt;

      await deps.repo.markDraftPublished(draft.draftId);

      const receipt: PublishReceiptRecord = {
        receiptId: newId(),
        routeId: validated.routeId,
        draftId: draft.draftId,
        idempotencyKey,
        resultKind: 'published',
        status: 'PUBLISHED',
        publishedAt,
        effectiveFrom,
      };
      await deps.repo.saveReceipt(receipt);

      return {
        ok: true,
        data: {
          receiptId: receipt.receiptId,
          routeId: receipt.routeId,
          draftId: receipt.draftId,
          idempotencyKey: receipt.idempotencyKey,
          resultKind: receipt.resultKind,
          status: receipt.status,
          publishedAt: receipt.publishedAt,
          effectiveFrom: receipt.effectiveFrom,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        ok: false,
        error: { code: 'INTERNAL', message },
      };
    }
  };
}

export function createInMemoryPublishRepo(
  drafts: RouteDraftRecord[] = [],
): TransportRoutePublishRepo {
  const draftMap = new Map<string, RouteDraftRecord>();
  for (const d of drafts) {
    draftMap.set(d.draftId, { ...d });
  }
  const receipts = new Map<string, PublishReceiptRecord>();

  return {
    async findDraft(draftId: string): Promise<RouteDraftRecord | null> {
      const found = draftMap.get(draftId);
      return found ? { ...found } : null;
    },
    async findReceiptByIdempotencyKey(
      idempotencyKey: string,
    ): Promise<PublishReceiptRecord | null> {
      const found = receipts.get(idempotencyKey);
      return found ? { ...found } : null;
    },
    async markDraftPublished(draftId: string): Promise<void> {
      const found = draftMap.get(draftId);
      if (found) {
        draftMap.set(draftId, { ...found, status: 'PUBLISHED' });
      }
    },
    async saveReceipt(receipt: PublishReceiptRecord): Promise<void> {
      receipts.set(receipt.idempotencyKey, { ...receipt });
    },
  };
}
