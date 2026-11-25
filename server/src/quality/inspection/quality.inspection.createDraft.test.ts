import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CreateDraftError,
  createCreateDraftHandler,
  InMemoryCreateDraftRepository,
} from './quality.inspection.createDraft.handler.js';

const SITE_ID = '11111111-1111-4111-8111-111111111111';
const LOT_ID = '22222222-2222-4222-8222-222222222222';
const PLAN_ID = '33333333-3333-4333-8333-333333333333';
const POLICY_ID = '44444444-4444-4444-8444-444444444444';
const APPROVAL_ID = '55555555-5555-4555-8555-555555555555';
const SNAPSHOT_ID = '66666666-6666-4666-8666-666666666666';
const REPORT_LINE_ID = '77777777-7777-4777-8777-777777777777';
const INSPECTOR_ID = '88888888-8888-4888-8888-888888888888';

function makeValidRequest(idempotencyKey: string = randomUUID()): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey,
    businessDate: '2025-01-15',
    reason: 'Routine incoming inspection',
    approvalRef: APPROVAL_ID,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      site: { id: SITE_ID, expectedVersion: 3 },
      lot: { id: LOT_ID, expectedVersion: 2 },
      reportLine: { id: REPORT_LINE_ID, expectedVersion: 1 },
      planRevision: { id: PLAN_ID, expectedVersion: 1 },
      assignedInspector: { id: INSPECTOR_ID, expectedVersion: 4 },
      scheduledAt: '2025-01-15T08:30:00Z',
      inspectionPurpose: 'incoming',
      draftPolicyRevisionId: POLICY_ID,
    },
  };
}

describe('quality.inspection.createDraft handler', () => {
  it('creates a draft and returns a completed receipt', async () => {
    const handler = createCreateDraftHandler({
      now: () => new Date('2025-01-15T09:00:00.000Z'),
    });
    const response = await handler(makeValidRequest('normal-key'));

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('quality.inspection.createDraft');
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2025-01-15T09:00:00.000Z');
    expect(response.receipt.affectedObjects).toEqual([
      {
        objectType: 'QualityInspectionDraft',
        objectId: response.result.draftId,
        version: 1,
      },
    ]);
    expect(response.result.state).toBe('draft');
    expect(response.result.draftVersion).toBe(1);
  });

  it('rejects a malformed payload with VALIDATION_ERROR', async () => {
    const handler = createCreateDraftHandler();
    const request = makeValidRequest('invalid-key');
    const payload = request.payload as Record<string, unknown>;
    delete payload.lot;

    await expect(handler(request)).rejects.toBeInstanceOf(CreateDraftError);
    await expect(handler(request)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400,
    });
  });

  it('replays the same idempotency key without creating a second draft', async () => {
    const repo = new InMemoryCreateDraftRepository();
    const handler = createCreateDraftHandler({
      repo,
      now: () => new Date('2025-01-15T09:00:00.000Z'),
    });
    const request = makeValidRequest('duplicate-key');

    const first = await handler(request);
    const second = await handler(request);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);
    expect(second.result.draftVersion).toBe(1);
  });

  it('rejects reuse of an idempotency key with a different request', async () => {
    const handler = createCreateDraftHandler();
    const first = makeValidRequest('conflict-key');
    await handler(first);

    const second = { ...first, reason: 'Changed reason' };
    await expect(handler(second)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      status: 409,
    });
  });
});
