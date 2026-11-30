import { describe, expect, it } from 'vitest';
import {
  createHandler,
  createInMemoryDeps,
  type ExemptionBasisRecord,
  type SuspendResponse,
} from './quality.exemptionBasis.suspend.handler.js';

function seedRecord(overrides: Partial<ExemptionBasisRecord> = {}): ExemptionBasisRecord {
  return {
    id: 'eb-001',
    status: 'ACTIVE',
    suspendedAt: null,
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    exemptionBasisId: 'eb-001',
    reason: 'regulatory review',
    operatorId: 'user-42',
    idempotencyKey: 'idem-key-1',
    ...overrides,
  };
}

describe('quality.exemptionBasis.suspend handler', () => {
  it('suspends an active exemption basis (happy path)', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const handler = createHandler({ deps });

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const value: SuspendResponse = result.value;
    expect(value.resultKind).toBe('SUSPENDED');
    expect(value.status).toBe('SUSPENDED');
    expect(value.exemptionBasisId).toBe('eb-001');
    expect(value.idempotencyKey).toBe('idem-key-1');
    expect(value.receiptId.length).toBeGreaterThan(0);
    expect(value.suspendedAt).toBe('2024-01-01T00:00:00.000Z');

    const stored = await deps.exemptionBasisRepo.findById('eb-001');
    expect(stored?.status).toBe('SUSPENDED');
    expect(stored?.suspendedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const handler = createHandler({ deps });

    const missingReason = await handler(validRequest({ reason: '   ' }));
    expect(missingReason.ok).toBe(false);
    if (!missingReason.ok) {
      expect(missingReason.error.code).toBe('INVALID_ARGUMENT');
      expect(missingReason.error.details?.field).toBe('reason');
    }

    const missingId = await handler(validRequest({ exemptionBasisId: '' }));
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) {
      expect(missingId.error.code).toBe('INVALID_ARGUMENT');
      expect(missingId.error.details?.field).toBe('exemptionBasisId');
    }

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same idempotencyKey', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const handler = createHandler({ deps });

    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.resultKind).toBe('SUSPENDED');
    expect(second.value.suspendedAt).toBe(first.value.suspendedAt);
  });

  it('returns NOT_FOUND for unknown exemption basis', async () => {
    const deps = createInMemoryDeps([]);
    const handler = createHandler({ deps });

    const result = await handler(validRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });

  it('returns CONFLICT when idempotencyKey is reused for another exemption basis', async () => {
    const deps = createInMemoryDeps([
      seedRecord({ id: 'eb-001' }),
      seedRecord({ id: 'eb-002' }),
    ]);
    const handler = createHandler({ deps });

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);

    const second = await handler(validRequest({ exemptionBasisId: 'eb-002' }));
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('CONFLICT');
    }
  });
});
