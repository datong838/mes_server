import { describe, expect, it } from 'vitest';

import {
  CREATE_DRAFT_SCHEMA_VERSION,
  CreateDraftError,
  createDraft,
  createDraftSafe,
  createInMemoryIdempotencyStore,
  validateCreateDraftRequest,
  type CreateDraftDeps,
} from './transport.freight.createDraft.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const DRAFT_VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;

function makeDeps(): CreateDraftDeps {
  let counter = 0;
  return {
    store: createInMemoryIdempotencyStore(),
    now: () => new Date('2024-03-04T05:06:07.000Z'),
    newId: () => {
      counter += 1;
      const head = String(counter).padStart(8, '0');
      const tail = String(counter).padStart(12, '0');
      return `${head}-0000-4000-8000-${tail}`;
    },
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: CREATE_DRAFT_SCHEMA_VERSION,
    idempotencyKey: 'idem-key-0001',
    businessDate: '2024-03-04',
    reason: 'create freight draft for review',
    sourceContext: { docType: 'transport.order', docId: 'TO-0001', revision: 3 },
    body: { freightTerms: 'FOB', weightKg: 1200, containers: [{ type: '40HQ', count: 2 }] },
    ...overrides,
  };
}

describe('transport.freight.createDraft', () => {
  it('creates a draft and returns a contract-compliant response', async () => {
    const deps = makeDeps();
    const response = await createDraft(validRequest(), deps);

    expect(response.schemaVersion).toBe(CREATE_DRAFT_SCHEMA_VERSION);
    expect(response.replayed).toBe(false);
    expect(response.completedAt).toBe('2024-03-04T05:06:07.000Z');
    expect(response.receiptId).toMatch(UUID_PATTERN);
    expect(response.snapshotId).toMatch(UUID_PATTERN);
    expect(response.receiptId).not.toBe(response.snapshotId);
    expect(response.result.draftId).toMatch(UUID_PATTERN);
    expect(response.result.draftRevisionId).toMatch(UUID_PATTERN);
    expect(response.result.draftVersion).toMatch(DRAFT_VERSION_PATTERN);
    expect(response.result.contentDigest).toMatch(SHA256_PATTERN);
    expect(response.result.state).toBe('draft');
    expect(response.result.formalEffect).toBe('none');

    const otherKey = await createDraft(validRequest({ idempotencyKey: 'idem-key-0002' }), deps);
    expect(otherKey.result.contentDigest).toBe(response.result.contentDigest);
    expect(otherKey.result.draftId).not.toBe(response.result.draftId);
  });

  it('rejects invalid request payloads with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();

    await expect(createDraft('not-an-object', deps)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(createDraft(validRequest({ reason: '' }), deps)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(
      createDraft(validRequest({ businessDate: '2024-02-30' }), deps),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      createDraft(validRequest({ schemaVersion: 'u21-transport.design.0' }), deps),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(createDraft(validRequest({ unexpected: true }), deps)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(
      createDraft(validRequest({ idempotencyKey: 'x'.repeat(129) }), deps),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(createDraft(validRequest({ body: [] }), deps)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('replays the first receipt for a repeated idempotencyKey', async () => {
    const deps = makeDeps();
    const first = await createDraft(validRequest(), deps);
    const second = await createDraft(validRequest(), deps);

    expect(second).toEqual(first);

    const safeReplay = await createDraftSafe(validRequest(), deps);
    expect(safeReplay.ok).toBe(true);
    if (safeReplay.ok) {
      expect(safeReplay.data.receiptId).toBe(first.receiptId);
      expect(safeReplay.data.replayed).toBe(false);
    }
  });

  it('rejects the same idempotencyKey reused with a different payload', async () => {
    const deps = makeDeps();
    await createDraft(validRequest(), deps);

    const outcome = await createDraftSafe(
      validRequest({ body: { freightTerms: 'CIF', weightKg: 1200 } }),
      deps,
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(outcome.error.details.length).toBeGreaterThan(0);
    }
  });

  it('exposes validator error details for malformed payloads', () => {
    expect(() => validateCreateDraftRequest({})).toThrowError(CreateDraftError);

    try {
      validateCreateDraftRequest({ schemaVersion: 'wrong' });
      throw new Error('validator should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(CreateDraftError);
      if (error instanceof CreateDraftError) {
        expect(error.code).toBe('INVALID_ARGUMENT');
        expect(error.details.length).toBeGreaterThan(0);
      }
    }

    const parsed = validateCreateDraftRequest(validRequest());
    expect(parsed.schemaVersion).toBe(CREATE_DRAFT_SCHEMA_VERSION);
    expect(parsed.businessDate).toBe('2024-03-04');
  });
});
