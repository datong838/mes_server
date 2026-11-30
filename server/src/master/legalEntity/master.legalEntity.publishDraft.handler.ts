import { randomUUID } from 'node:crypto';

export type ResultKind = 'published' | 'already_published';

export interface PublishDraftRequest {
  legalEntityId: string;
  draftVersion: number;
  idempotencyKey: string;
  operatorId: string;
  effectiveFrom?: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  legalEntityId: string;
  publishedVersion: number;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'ALREADY_PUBLISHED'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface LegalEntityDraftRecord {
  legalEntityId: string;
  draftVersion: number;
  status: 'draft' | 'published';
  publishedVersion: number | null;
  publishedAt: string | null;
}

export interface PublishReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  legalEntityId: string;
  publishedVersion: number;
  publishedAt: string;
  resultKind: ResultKind;
}

export interface LegalEntityRepo {
  findDraft(legalEntityId: string): Promise<LegalEntityDraftRecord | null>;
  findReceiptByIdempotencyKey(idempotencyKey: string): Promise<PublishReceiptRecord | null>;
  publishDraft(
    legalEntityId: string,
    draftVersion: number,
    publishedAt: string,
  ): Promise<LegalEntityDraftRecord>;
  saveReceipt(receipt: PublishReceiptRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: LegalEntityRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z)?$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

interface ValidatedInput {
  legalEntityId: string;
  draftVersion: number;
  idempotencyKey: string;
  operatorId: string;
  effectiveFrom?: string;
}

function validateRequest(raw: unknown): HandlerResult<ValidatedInput> {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }

  const { legalEntityId, draftVersion, idempotencyKey, operatorId, effectiveFrom } = raw;

  if (typeof legalEntityId !== 'string' || !ID_PATTERN.test(legalEntityId)) {
    return fail('INVALID_ARGUMENT', 'legalEntityId is required and must match [A-Za-z0-9._:-]{1,128}');
  }
  if (typeof draftVersion !== 'number' || !Number.isInteger(draftVersion) || draftVersion < 1) {
    return fail('INVALID_ARGUMENT', 'draftVersion must be a positive integer');
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required and must match [A-Za-z0-9._:-]{8,128}');
  }
  if (typeof operatorId !== 'string' || !ID_PATTERN.test(operatorId)) {
    return fail('INVALID_ARGUMENT', 'operatorId is required and must match [A-Za-z0-9._:-]{1,128}');
  }
  if (effectiveFrom !== undefined) {
    if (typeof effectiveFrom !== 'string' || !ISO_DATE_PATTERN.test(effectiveFrom)) {
      return fail('INVALID_ARGUMENT', 'effectiveFrom must be an ISO-8601 date or date-time string');
    }
  }

  const validated: ValidatedInput = { legalEntityId, draftVersion, idempotencyKey, operatorId };
  if (effectiveFrom !== undefined) {
    validated.effectiveFrom = effectiveFrom;
  }
  return { ok: true, data: validated };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

export async function publishDraft(
  raw: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<PublishDraftResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  const input = validated.data;
  const clock = deps.clock ?? defaultClock;
  const idGenerator = deps.idGenerator ?? defaultIdGenerator;

  try {
    const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(input.idempotencyKey);
    if (existingReceipt) {
      if (
        existingReceipt.legalEntityId !== input.legalEntityId ||
        existingReceipt.publishedVersion !== input.draftVersion
      ) {
        return fail('INVALID_ARGUMENT', 'idempotencyKey already used for a different publish request', {
          idempotencyKey: input.idempotencyKey,
        });
      }
      return {
        ok: true,
        data: {
          receiptId: existingReceipt.receiptId,
          idempotencyKey: existingReceipt.idempotencyKey,
          resultKind: 'already_published',
          legalEntityId: existingReceipt.legalEntityId,
          publishedVersion: existingReceipt.publishedVersion,
          publishedAt: existingReceipt.publishedAt,
        },
      };
    }

    const draft = await deps.repo.findDraft(input.legalEntityId);
    if (!draft) {
      return fail('NOT_FOUND', 'legal entity draft not found', { legalEntityId: input.legalEntityId });
    }
    if (draft.draftVersion !== input.draftVersion) {
      return fail('VERSION_CONFLICT', 'draftVersion does not match current draft', {
        expected: draft.draftVersion,
        actual: input.draftVersion,
      });
    }
    if (draft.status === 'published') {
      return fail('ALREADY_PUBLISHED', 'legal entity draft is already published', {
        legalEntityId: input.legalEntityId,
        publishedVersion: draft.publishedVersion,
      });
    }

    const publishedAt = clock.now().toISOString();
    const published = await deps.repo.publishDraft(input.legalEntityId, input.draftVersion, publishedAt);

    const receipt: PublishReceiptRecord = {
      receiptId: idGenerator.next(),
      idempotencyKey: input.idempotencyKey,
      legalEntityId: published.legalEntityId,
      publishedVersion: published.publishedVersion ?? input.draftVersion,
      publishedAt: published.publishedAt ?? publishedAt,
      resultKind: 'published',
    };
    await deps.repo.saveReceipt(receipt);

    return {
      ok: true,
      data: {
        receiptId: receipt.receiptId,
        idempotencyKey: receipt.idempotencyKey,
        resultKind: 'published',
        legalEntityId: receipt.legalEntityId,
        publishedVersion: receipt.publishedVersion,
        publishedAt: receipt.publishedAt,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return fail('INTERNAL_ERROR', 'failed to publish legal entity draft', { message });
  }
}

export async function handler(raw: unknown, deps: HandlerDeps): Promise<HandlerResult<PublishDraftResponse>> {
  return publishDraft(raw, deps);
}

export default handler;
