import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  revokeQuotation,
  type HandlerDeps,
  type QuotationRecord,
} from './supplier.revokeQuotation.handler.js';

function seedRecord(overrides: Partial<QuotationRecord> = {}): QuotationRecord {
  return {
    quotationId: 'q-1001',
    supplierId: 'sup-1',
    status: 'submitted',
    version: 1,
    revokedAt: null,
    revokeReason: null,
    ...overrides,
  };
}

function fixedClock(iso: string): HandlerDeps['clock'] {
  return { now: () => new Date(iso) };
}

describe('supplier.revokeQuotation', () => {
  it('revokes a submitted quotation (happy path)', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    deps.clock = fixedClock('2024-05-01T10:00:00.000Z');

    const result = await revokeQuotation(deps, {
      quotationId: 'q-1001',
      supplierId: 'sup-1',
      reason: 'price changed',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('revoked');
    expect(result.data.version).toBe(2);
    expect(result.data.revokedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(result.data.idempotentReplay).toBe(false);

    const stored = await deps.quotationRepo.findById('q-1001');
    expect(stored?.status).toBe('revoked');
    expect(stored?.revokeReason).toBe('price changed');
  });

  it('rejects invalid arguments', async () => {
    const deps = createInMemoryDeps([seedRecord()]);

    const missingId = await revokeQuotation(deps, { supplierId: 'sup-1' });
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) {
      expect(missingId.error.code).toBe('INVALID_ARGUMENT');
    }

    const badReason = await revokeQuotation(deps, {
      quotationId: 'q-1001',
      supplierId: 'sup-1',
      reason: 'x'.repeat(501),
    });
    expect(badReason.ok).toBe(false);
    if (!badReason.ok) {
      expect(badReason.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await revokeQuotation(deps, null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission with the same idempotency key', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    deps.clock = fixedClock('2024-05-01T10:00:00.000Z');

    const payload = {
      quotationId: 'q-1001',
      supplierId: 'sup-1',
      idempotencyKey: 'idem-abc',
    };

    const first = await revokeQuotation(deps, payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotentReplay).toBe(false);
    expect(first.data.version).toBe(2);

    const second = await revokeQuotation(deps, payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(2);
    expect(second.data.revokedAt).toBe(first.data.revokedAt);
  });

  it('returns NOT_FOUND for unknown quotation and FORBIDDEN for foreign supplier', async () => {
    const deps = createInMemoryDeps([seedRecord()]);

    const notFound = await revokeQuotation(deps, {
      quotationId: 'q-missing',
      supplierId: 'sup-1',
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    const forbidden = await revokeQuotation(deps, {
      quotationId: 'q-1001',
      supplierId: 'sup-other',
    });
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) {
      expect(forbidden.error.code).toBe('FORBIDDEN');
    }
  });

  it('rejects revocation of an accepted quotation', async () => {
    const deps = createInMemoryDeps([seedRecord({ status: 'accepted' })]);
    const result = await revokeQuotation(deps, {
      quotationId: 'q-1001',
      supplierId: 'sup-1',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CONFLICT_STATE');
    }
  });
});
