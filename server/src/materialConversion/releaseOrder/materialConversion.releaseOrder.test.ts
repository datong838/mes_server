import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  MATERIAL_CONVERSION_SCHEMA_VERSION,
  ReleaseOrderError,
  createInMemoryReleaseOrderRepo,
  createReleaseOrderHandler,
  validateReleaseOrderRequest,
} from './materialConversion.releaseOrder.handler.js';
import type {
  ReleaseOrderHandler,
  ReleaseOrderResponse,
} from './materialConversion.releaseOrder.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

function documentRef(): Record<string, unknown> {
  return { id: randomUUID(), kind: 'conversion.document', revision: '1' };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: MATERIAL_CONVERSION_SCHEMA_VERSION,
    idempotencyKey: `idem-${randomUUID()}`,
    approvalBindingId: randomUUID(),
    policyRevisionId: randomUUID(),
    sourceContext: documentRef(),
    reason: 'release the validated material conversion draft',
    draft: documentRef(),
    draftRevisionId: randomUUID(),
    contentDigest: DIGEST_A,
    validationReportId: randomUUID(),
    dependencySnapshotId: randomUUID(),
    legalEntityId: randomUUID(),
    siteId: randomUUID(),
    supplierId: randomUUID(),
    orderNo: 'CO-2024-0001',
    balanceUomId: randomUUID(),
    plannedInputQuantity: '12.500000',
    dueOn: '2024-06-30',
    terms: documentRef(),
    ...overrides,
  };
}

function sequentialIdFactory(): { next: () => string; count: () => number } {
  let counter = 0;
  return {
    next: () => {
      const suffix = String(counter).padStart(12, '0');
      counter += 1;
      return `00000000-0000-4000-8000-${suffix}`;
    },
    count: () => counter,
  };
}

function expectInvalid(handler: ReleaseOrderHandler, raw: unknown): ReleaseOrderError {
  try {
    handler(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(ReleaseOrderError);
    const failure = error as ReleaseOrderError;
    expect(failure.code).toBe('INVALID_INPUT');
    expect(failure.status).toBe(400);
    expect(failure.details.length).toBeGreaterThan(0);
    return failure;
  }
  throw new Error('expected ReleaseOrderError(INVALID_INPUT) but the handler succeeded');
}

function assertValidResponse(response: ReleaseOrderResponse): void {
  expect(response.schemaVersion).toBe(MATERIAL_CONVERSION_SCHEMA_VERSION);
  expect(response.replayed).toBe(false);
  expect(response.receiptId).toMatch(UUID_PATTERN);
  expect(response.snapshotId).toMatch(UUID_PATTERN);
  expect(new Date(response.completedAt).toISOString()).toBe(response.completedAt);
  expect(response.completedAt.endsWith('Z')).toBe(true);

  const result = response.result;
  expect(result.conversionOrderId).toMatch(UUID_PATTERN);
  expect(result.subcontractOrderId).toMatch(UUID_PATTERN);
  expect(result.resolutionId).toMatch(UUID_PATTERN);
  expect(result.rootVersion).toMatch(/^[1-9][0-9]{0,18}$/);
  expect(result.state).toBe('open');
  expect(result.batchId).toBeNull();
  expect(Array.isArray(result.inputIds)).toBe(true);
  expect(Array.isArray(result.outputIds)).toBe(true);
  expect(Array.isArray(result.attributionIds)).toBe(true);
  expect(Array.isArray(result.lossIds)).toBe(true);
  expect(Array.isArray(result.subcontractReceiptIds)).toBe(true);
  expect(Array.isArray(result.sourceAllocationIds)).toBe(true);
  expect(Array.isArray(result.inventoryTxnIds)).toBe(true);
  for (const id of [...result.inputIds, ...result.outputIds, ...result.inventoryTxnIds]) {
    expect(id).toMatch(UUID_PATTERN);
  }
  expect(typeof result.reconciliationArchive).toBe('object');
  expect(result.reconciliationArchive).not.toBeNull();
  expect(result.qualificationGranted).toBe(false);
  expect(result.financialPaymentRequested).toBe(false);
  expect(result.externalActuationRequested).toBe(false);
}

describe('materialConversion.releaseOrder', () => {
  it('releases a conversion order for a valid request', () => {
    const repo = createInMemoryReleaseOrderRepo();
    const ids = sequentialIdFactory();
    const handler = createReleaseOrderHandler({
      repo,
      newId: ids.next,
      now: () => new Date('2024-02-01T10:15:30.000Z'),
    });

    const request = validRequest();
    const response = handler(request);

    assertValidResponse(response);
    expect(response.completedAt).toBe('2024-02-01T10:15:30.000Z');
    expect(response.result.inputIds).toHaveLength(1);
    expect(response.result.outputIds).toHaveLength(1);
    expect(response.result.attributionIds).toEqual([]);
    expect(repo.size()).toBe(1);

    const parsed = validateReleaseOrderRequest(request);
    expect(parsed.schemaVersion).toBe(MATERIAL_CONVERSION_SCHEMA_VERSION);
    expect(parsed.orderNo).toBe('CO-2024-0001');
    expect(parsed.plannedInputQuantity).toBe('12.500000');
    expect(parsed.dueOn).toBe('2024-06-30');
  });

  it('rejects invalid payloads with INVALID_INPUT and does not persist anything', () => {
    const repo = createInMemoryReleaseOrderRepo();
    const handler = createReleaseOrderHandler({ repo });

    const badDigest = expectInvalid(handler, validRequest({ contentDigest: 'ABC' }));
    expect(badDigest.details.some((detail) => detail.includes('contentDigest'))).toBe(true);

    const emptyOrderNo = expectInvalid(handler, validRequest({ orderNo: '' }));
    expect(emptyOrderNo.details.some((detail) => detail.includes('orderNo'))).toBe(true);

    const zeroQuantity = expectInvalid(handler, validRequest({ plannedInputQuantity: '0.000' }));
    expect(zeroQuantity.details.some((detail) => detail.includes('plannedInputQuantity'))).toBe(true);

    const badUuid = expectInvalid(handler, validRequest({ siteId: 'not-a-uuid' }));
    expect(badUuid.details.some((detail) => detail.includes('siteId'))).toBe(true);

    const badDate = expectInvalid(handler, validRequest({ dueOn: '2024-02-31' }));
    expect(badDate.details.some((detail) => detail.includes('dueOn'))).toBe(true);

    const missingField = validRequest();
    delete missingField.terms;
    const missing = expectInvalid(handler, missingField);
    expect(missing.details.some((detail) => detail.includes('missing required field: terms'))).toBe(true);

    const extraField = expectInvalid(handler, validRequest({ unexpected: true }));
    expect(extraField.details.some((detail) => detail.includes('unexpected field: unexpected'))).toBe(true);

    expect(expectInvalid(handler, null).code).toBe('INVALID_INPUT');
    expect(repo.size()).toBe(0);
  });

  it('replays the identical response for a duplicate submission (same idempotency key)', () => {
    const repo = createInMemoryReleaseOrderRepo();
    const ids = sequentialIdFactory();
    const handler = createReleaseOrderHandler({
      repo,
      newId: ids.next,
      now: () => new Date('2024-03-05T08:00:00.000Z'),
    });

    const request = validRequest({ idempotencyKey: 'idem-replay-0001' });
    const first = handler(request);
    const idsAfterFirst = ids.count();
    const second = handler({ ...request });

    expect(second).toEqual(first);
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(second.replayed).toBe(false);
    expect(ids.count()).toBe(idsAfterFirst);
    expect(repo.size()).toBe(1);

    const third = handler(validRequest({ idempotencyKey: 'idem-replay-0002' }));
    expect(third.receiptId).not.toBe(first.receiptId);
    expect(repo.size()).toBe(2);
  });

  it('rejects a duplicate idempotency key carrying a different content digest', () => {
    const repo = createInMemoryReleaseOrderRepo();
    const handler = createReleaseOrderHandler({ repo });

    const key = 'idem-conflict-0001';
    const first = handler(validRequest({ idempotencyKey: key, contentDigest: DIGEST_A }));
    expect(repo.size()).toBe(1);

    let conflict: unknown;
    try {
      handler(validRequest({ idempotencyKey: key, contentDigest: DIGEST_B }));
    } catch (error) {
      conflict = error;
    }

    expect(conflict).toBeInstanceOf(ReleaseOrderError);
    const failure = conflict as ReleaseOrderError;
    expect(failure.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(failure.status).toBe(409);
    expect(failure.details.some((detail) => detail.includes(key))).toBe(true);
    expect(repo.size()).toBe(1);

    const replay = handler(validRequest({ idempotencyKey: key, contentDigest: DIGEST_A }));
    expect(replay.receiptId).toBe(first.receiptId);
  });
});
