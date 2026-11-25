import { beforeEach, describe, expect, it } from 'vitest';
import {
  InMemoryQualityRepo,
  createApproveDispositionHandler,
} from './quality.approveDisposition.handler.js';

const NC_ID = '11111111-1111-4111-8111-111111111111';
const INSPECTION_ID = '22222222-2222-4222-8222-222222222222';
const APPROVAL_REF = '33333333-3333-4333-8333-333333333333';
const DEPENDENCY_SNAPSHOT_ID = '44444444-4444-4444-8444-444444444444';
const UOM_ID = '55555555-5555-4555-8555-555555555555';
const CUSTOMER_ID = '66666666-6666-4666-8666-666666666666';

function makeIdGenerator(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
  };
}

function makeRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-1',
    businessDate: '2025-01-15',
    reason: 'Approved after review',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: DEPENDENCY_SNAPSHOT_ID,
    payload: {
      nonconformance: { id: NC_ID, expectedVersion: 1 },
      inspection: { id: INSPECTION_ID, expectedVersion: 1 },
      disposition: 'rework',
      quantity: { value: '12.5', uomId: UOM_ID },
      scope: {
        purpose: 'specified_customer',
        customerId: CUSTOMER_ID,
        validUntil: '2025-02-01T00:00:00Z',
        conditions: 'Only for the specified customer',
      },
    },
  };
}

describe('quality.approveDisposition', () => {
  let repo: InMemoryQualityRepo;
  let handler: ReturnType<typeof createApproveDispositionHandler>;

  beforeEach(() => {
    repo = new InMemoryQualityRepo();
    repo.seedNonconformance(NC_ID, 1);
    repo.seedInspection(INSPECTION_ID, 1);
    handler = createApproveDispositionHandler({
      repo,
      now: () => new Date('2025-01-15T12:00:00.000Z'),
      generateId: makeIdGenerator(),
    });
  });

  it('approves a valid disposition and returns a completed receipt', async () => {
    const response = await handler(makeRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('quality.approveDisposition');
    expect(response.receipt.resultKind).toBe('approved');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2025-01-15T12:00:00.000Z');
    expect(response.result.nonconformanceId).toBe(NC_ID);
    expect(response.receipt.affectedObjects).toEqual(
      expect.arrayContaining([
        { objectType: 'Nonconformance', objectId: NC_ID, version: 2 },
        { objectType: 'Inspection', objectId: INSPECTION_ID, version: 1 },
      ]),
    );
    expect(repo.getNonconformance(NC_ID)?.version).toBe(2);
  });

  it('rejects a non-positive quantity with VALIDATION_ERROR', async () => {
    const request = makeRequest();
    const payload = request.payload as Record<string, unknown>;
    const quantity = payload.quantity as Record<string, unknown>;
    quantity.value = '0.000000';

    await expect(handler(request)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400,
    });
  });

  it('replays an identical command without advancing the version twice', async () => {
    const request = makeRequest();
    const first = await handler(request);
    const second = await handler(request);

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result).toEqual(first.result);
    expect(repo.getNonconformance(NC_ID)?.version).toBe(2);
  });

  it('rejects reuse of an idempotency key with a different request', async () => {
    await handler(makeRequest());
    const changed = makeRequest();
    changed.reason = 'A different approval reason';

    await expect(handler(changed)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      status: 409,
    });
  });

  it('rejects stale expected versions with VERSION_CONFLICT', async () => {
    const request = makeRequest();
    const payload = request.payload as Record<string, unknown>;
    const nonconformance = payload.nonconformance as Record<string, unknown>;
    nonconformance.expectedVersion = 5;

    await expect(handler(request)).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
      status: 409,
    });
  });
});
