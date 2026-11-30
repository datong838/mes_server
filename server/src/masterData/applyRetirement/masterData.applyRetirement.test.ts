import { describe, expect, it } from 'vitest';
import {
  createApplyRetirementHandler,
  createFixedClock,
  createInMemoryRepo,
  createSequentialId,
  validateRequest,
  type ApplyRetirementRequest,
  type MasterDataRow,
} from './masterData.applyRetirement.handler.js';

const SEED: readonly MasterDataRow[] = [
  { masterDataId: 'MD-001', retired: false },
  { masterDataId: 'MD-002', retired: true },
];

function buildHandler() {
  const repo = createInMemoryRepo(SEED);
  const handler = createApplyRetirementHandler({
    repo,
    clock: createFixedClock('2024-05-01T08:00:00.000Z'),
    id: createSequentialId('RET'),
  });
  return { repo, handler };
}

function validRequest(overrides: Partial<ApplyRetirementRequest> = {}): ApplyRetirementRequest {
  return {
    masterDataId: 'MD-001',
    applicantId: 'USR-100',
    reason: 'duplicate record merged into MD-009',
    effectiveDate: '2024-06-01',
    idempotencyKey: 'idem-key-001',
    ...overrides,
  };
}

describe('masterData.applyRetirement handler', () => {
  it('creates a pending retirement request on the happy path', async () => {
    const { handler } = buildHandler();
    const result = await handler(validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.masterDataId).toBe('MD-001');
    expect(result.value.status).toBe('PENDING');
    expect(result.value.effectiveDate).toBe('2024-06-01');
    expect(result.value.createdAt).toBe('2024-05-01T08:00:00.000Z');
    expect(result.value.idempotentReplay).toBe(false);
    expect(result.value.retirementId).toMatch(/^RET-000001-/);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = buildHandler();

    const missing = await handler({ masterDataId: 'MD-001' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
      expect(missing.error.details?.['missing']).toEqual(
        expect.arrayContaining(['applicantId', 'reason', 'effectiveDate', 'idempotencyKey']),
      );
    }

    const badDate = await handler(validRequest({ effectiveDate: '2024-13-40' }));
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const tooLong = await handler(validRequest({ reason: 'x'.repeat(501) }));
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { handler } = buildHandler();
    const first = await handler(validRequest());
    const second = await handler(validRequest());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.retirementId).toBe(first.value.retirementId);
    expect(second.value.idempotentReplay).toBe(true);
    expect(first.value.idempotentReplay).toBe(false);
  });

  it('reports IDEMPOTENCY_CONFLICT when the key is reused for another target', async () => {
    const { handler } = buildHandler();
    const first = await handler(validRequest());
    expect(first.ok).toBe(true);
    const conflict = await handler(validRequest({ masterDataId: 'MD-002' }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns MASTER_DATA_NOT_FOUND and MASTER_DATA_ALREADY_RETIRED for bad targets', async () => {
    const { handler } = buildHandler();
    const notFound = await handler(validRequest({ masterDataId: 'MD-404' }));
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.error.code).toBe('MASTER_DATA_NOT_FOUND');

    const retired = await handler(validRequest({ masterDataId: 'MD-002', idempotencyKey: 'idem-key-002' }));
    expect(retired.ok).toBe(false);
    if (!retired.ok) expect(retired.error.code).toBe('MASTER_DATA_ALREADY_RETIRED');
  });

  it('validateRequest trims reason and accepts a well-formed payload', () => {
    const result = validateRequest(validRequest({ reason: '  obsolete  ' }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.reason).toBe('obsolete');
  });
});
