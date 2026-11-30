import { describe, expect, it } from 'vitest';
import {
  createInMemoryReviseDraftRepo,
  createReviseDraftHandler,
  isHandlerError,
  type DraftRecord,
  type HandlerResult,
  type ReviseDraftResponse,
} from './engineering.routeParameterProfile.reviseDraft.handler.js';

function seedDraft(): DraftRecord {
  return {
    draftId: 'draft-1',
    version: 1,
    name: 'initial',
    description: 'initial description',
    parameters: [{ key: 'a', value: '1' }],
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function makeHandler() {
  let seq = 0;
  return createReviseDraftHandler({
    repo: createInMemoryReviseDraftRepo([seedDraft()]),
    newId: () => `receipt-${++seq}`,
    now: () => '2024-02-02T00:00:00.000Z',
  });
}

function asSuccess(result: HandlerResult): ReviseDraftResponse {
  if (isHandlerError(result)) {
    throw new Error(`expected success but got error ${result.error.code}`);
  }
  return result;
}

describe('engineering.routeParameterProfile.reviseDraft', () => {
  it('revises an existing draft on the happy path', () => {
    const handler = makeHandler();
    const result = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-1',
      expectedVersion: 1,
      patch: { name: 'renamed', parameters: [{ key: 'b', value: '2' }] },
    });
    const ok = asSuccess(result);
    expect(ok.resultKind).toBe('revised');
    expect(ok.draftId).toBe('draft-1');
    expect(ok.version).toBe(2);
    expect(ok.receiptId).toBe('receipt-1');
    expect(ok.updatedAt).toBe('2024-02-02T00:00:00.000Z');
  });

  it('rejects invalid arguments', () => {
    const handler = makeHandler();
    const missingId = handler({ idempotencyKey: 'idem-x', expectedVersion: 1, patch: {} });
    expect(isHandlerError(missingId)).toBe(true);
    if (isHandlerError(missingId)) {
      expect(missingId.error.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-y',
      expectedVersion: 0,
      patch: {},
    });
    expect(isHandlerError(badVersion)).toBe(true);
    if (isHandlerError(badVersion)) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
    }

    const badPatch = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-z',
      expectedVersion: 1,
      patch: { parameters: [{ key: '', value: '1' }] },
    });
    expect(isHandlerError(badPatch)).toBe(true);
    if (isHandlerError(badPatch)) {
      expect(badPatch.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same idempotencyKey', () => {
    const handler = makeHandler();
    const req = {
      draftId: 'draft-1',
      idempotencyKey: 'idem-dup',
      expectedVersion: 1,
      patch: { name: 'renamed' },
    };
    const first = asSuccess(handler(req));
    expect(first.resultKind).toBe('revised');
    expect(first.version).toBe(2);

    const second = asSuccess(handler(req));
    expect(second.resultKind).toBe('replayed');
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(first.version);
  });

  it('reports NOT_FOUND and VERSION_CONFLICT with proper error codes', () => {
    const handler = makeHandler();
    const notFound = handler({
      draftId: 'missing',
      idempotencyKey: 'idem-nf',
      expectedVersion: 1,
      patch: {},
    });
    expect(isHandlerError(notFound)).toBe(true);
    if (isHandlerError(notFound)) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    const conflict = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-cf',
      expectedVersion: 99,
      patch: {},
    });
    expect(isHandlerError(conflict)).toBe(true);
    if (isHandlerError(conflict)) {
      expect(conflict.error.code).toBe('VERSION_CONFLICT');
    }
  });
});
