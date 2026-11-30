import { describe, expect, it } from 'vitest';
import {
  createInMemoryPurchaseRequestRepo,
  createReviseDraftHandler,
  isPurchaseError,
  type PurchaseRequestRecord,
  type ReviseDraftResponse,
} from './purchase.request.reviseDraft.handler.js';

function seedRecord(overrides: Partial<PurchaseRequestRecord> = {}): PurchaseRequestRecord {
  return {
    requestId: 'PR-1001',
    status: 'DRAFT',
    version: 1,
    applicantId: 'U-001',
    departmentId: 'D-001',
    remark: 'initial',
    lines: [
      { lineNo: 1, materialCode: 'M-001', quantity: 2, unit: 'PCS' },
    ],
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildHandler(seed: PurchaseRequestRecord[] = [seedRecord()]) {
  const repo = createInMemoryPurchaseRequestRepo(seed);
  let seq = 0;
  const handler = createReviseDraftHandler({
    repo,
    newId: () => `receipt-${(seq += 1)}`,
    now: () => new Date('2024-02-02T03:04:05.000Z'),
  });
  return { repo, handler };
}

function expectOk(result: Awaited<ReturnType<ReturnType<typeof buildHandler>['handler']>>): ReviseDraftResponse {
  if (!result.ok) {
    throw new Error(`expected ok result, got error ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

describe('purchase.request.reviseDraft', () => {
  it('revises a DRAFT request and bumps version', async () => {
    const { repo, handler } = buildHandler();
    const result = await handler({
      requestId: 'PR-1001',
      idempotencyKey: 'idem-1',
      expectedVersion: 1,
      remark: 'updated remark',
      lines: [{ lineNo: 1, materialCode: 'M-002', quantity: 5, unit: 'BOX' }],
    });

    const value = expectOk(result);
    expect(value.resultKind).toBe('REVISED');
    expect(value.requestId).toBe('PR-1001');
    expect(value.version).toBe(2);
    expect(value.status).toBe('DRAFT');
    expect(value.receiptId).toBe('receipt-1');
    expect(value.updatedAt).toBe('2024-02-02T03:04:05.000Z');

    const stored = await repo.findById('PR-1001');
    expect(stored).not.toBeNull();
    expect(stored?.version).toBe(2);
    expect(stored?.remark).toBe('updated remark');
    expect(stored?.lines).toHaveLength(1);
    expect(stored?.lines[0]?.materialCode).toBe('M-002');
    expect(stored?.lines[0]?.quantity).toBe(5);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = buildHandler();

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const missingKey = await handler({ requestId: 'PR-1001', expectedVersion: 1 });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.error.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler({
      requestId: 'PR-1001',
      idempotencyKey: 'idem-bad',
      expectedVersion: 0,
    });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
    }

    const badLines = await handler({
      requestId: 'PR-1001',
      idempotencyKey: 'idem-bad-lines',
      expectedVersion: 1,
      lines: [{ lineNo: 1, materialCode: 'M-001', quantity: -1, unit: 'PCS' }],
    });
    expect(badLines.ok).toBe(false);
    if (!badLines.ok) {
      expect(badLines.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { repo, handler } = buildHandler();
    const payload = {
      requestId: 'PR-1001',
      idempotencyKey: 'idem-repeat',
      expectedVersion: 1,
      remark: 'first write',
    };

    const first = expectOk(await handler(payload));
    expect(first.resultKind).toBe('REVISED');
    expect(first.version).toBe(2);

    const second = expectOk(await handler(payload));
    expect(second.resultKind).toBe('REPLAYED');
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(first.version);

    const stored = await repo.findById('PR-1001');
    expect(stored?.version).toBe(2);
    expect(stored?.remark).toBe('first write');
  });

  it('reports NOT_FOUND, INVALID_STATUS and VERSION_CONFLICT', async () => {
    const { handler } = buildHandler([
      seedRecord(),
      seedRecord({ requestId: 'PR-2002', status: 'SUBMITTED' }),
    ]);

    const notFound = await handler({
      requestId: 'PR-9999',
      idempotencyKey: 'idem-nf',
      expectedVersion: 1,
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    const invalidStatus = await handler({
      requestId: 'PR-2002',
      idempotencyKey: 'idem-status',
      expectedVersion: 1,
    });
    expect(invalidStatus.ok).toBe(false);
    if (!invalidStatus.ok) {
      expect(invalidStatus.error.code).toBe('INVALID_STATUS');
    }

    const conflict = await handler({
      requestId: 'PR-1001',
      idempotencyKey: 'idem-conflict',
      expectedVersion: 7,
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('VERSION_CONFLICT');
      expect(isPurchaseError(conflict.error)).toBe(true);
    }
  });
});
