import { describe, expect, it } from 'vitest';

import {
  DraftValidateCurrentError,
  DraftValidateCurrentErrorCode,
  InMemoryDraftRepo,
  InMemoryIdempotencyRepo,
  createValidateCurrentHandler,
  parseValidateCurrentRequest,
  validateCurrent,
  type DraftRecord,
  type ValidateCurrentDeps,
} from './draft.validateCurrent.handler.js';

function makeRecord(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    draftId: 'draft-1',
    tenantId: 'tenant-1',
    currentVersion: 3,
    status: 'draft',
    updatedAt: '2024-01-01T00:00:00.000Z',
    requiredFields: ['title', 'body'],
    presentFields: ['title', 'body'],
    ...overrides,
  };
}

function makeDeps(records: readonly DraftRecord[] = [makeRecord()]): ValidateCurrentDeps {
  return {
    draftRepo: new InMemoryDraftRepo(records),
    idempotencyRepo: new InMemoryIdempotencyRepo(),
    now: () => new Date('2024-05-01T12:00:00.000Z'),
  };
}

const validInput = {
  tenantId: 'tenant-1',
  draftId: 'draft-1',
  expectedVersion: 3,
  idempotencyKey: 'idem-1',
};

describe('draft.validateCurrent', () => {
  it('validates a complete draft and marks it validated', async () => {
    const deps = makeDeps();
    const response = await validateCurrent(validInput, deps);

    expect(response.valid).toBe(true);
    expect(response.missingFields).toEqual([]);
    expect(response.version).toBe(3);
    expect(response.replayed).toBe(false);
    expect(response.validatedAt).toBe('2024-05-01T12:00:00.000Z');

    const stored = await deps.draftRepo.findById('tenant-1', 'draft-1');
    expect(stored?.status).toBe('validated');
  });

  it('reports missing fields without marking the draft validated', async () => {
    const deps = makeDeps([makeRecord({ presentFields: ['title'] })]);
    const response = await validateCurrent(validInput, deps);

    expect(response.valid).toBe(false);
    expect(response.missingFields).toEqual(['body']);

    const stored = await deps.draftRepo.findById('tenant-1', 'draft-1');
    expect(stored?.status).toBe('draft');
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const deps = makeDeps();
    await expect(
      validateCurrent({ ...validInput, expectedVersion: 0 }, deps),
    ).rejects.toBeInstanceOf(DraftValidateCurrentError);

    await expect(
      validateCurrent({ ...validInput, tenantId: '' }, deps),
    ).rejects.toMatchObject({ code: DraftValidateCurrentErrorCode.INVALID_INPUT });

    expect(() => parseValidateCurrentRequest(null)).toThrow(DraftValidateCurrentError);
  });

  it('replays the same idempotency key without re-running validation', async () => {
    const deps = makeDeps();
    const first = await validateCurrent(validInput, deps);
    const second = await validateCurrent(validInput, deps);

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.validatedAt).toBe(first.validatedAt);
    expect(second.draftId).toBe(first.draftId);
  });

  it('returns 404 for unknown draft and 409 for version conflict via handler', async () => {
    const handler = createValidateCurrentHandler(makeDeps());

    const notFound = await handler({ ...validInput, draftId: 'missing' });
    expect(notFound.status).toBe(404);

    const conflict = await handler({ ...validInput, expectedVersion: 99 });
    expect(conflict.status).toBe(409);

    const badRequest = await handler({ ...validInput, idempotencyKey: '' });
    expect(badRequest.status).toBe(400);

    const ok = await handler(validInput);
    expect(ok.status).toBe(200);
  });
});
