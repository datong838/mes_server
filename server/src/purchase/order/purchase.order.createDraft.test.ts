import { describe, expect, it } from 'vitest';

import {
  createInMemoryPurchaseOrderDraftRepo,
  createPurchaseOrderCreateDraftHandler,
} from './purchase.order.createDraft.handler.js';

function makeRequest(idempotencyKey: string): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey,
    businessDate: '2024-02-29',
    reason: 'approved purchase request',
    approvalRef: '11111111-1111-4111-8111-111111111111',
    dependencySnapshotId: '22222222-2222-4222-8222-222222222222',
    payload: {
      legalEntity: {
        id: '33333333-3333-4333-8333-333333333333',
        expectedVersion: 1,
      },
      site: {
        id: '44444444-4444-4444-8444-444444444444',
        expectedVersion: 1,
      },
      supplier: {
        id: '55555555-5555-4555-8555-555555555555',
        expectedVersion: 1,
      },
      orderedOn: '2024-02-28',
      currencyCode: 'USD',
      lines: [
        {
          clientLineKey: 'line-1',
          approvedRequestLine: {
            id: '66666666-6666-4666-8666-666666666666',
            expectedVersion: 1,
          },
          item: {
            id: '77777777-7777-4777-8777-777777777777',
            expectedVersion: 1,
          },
          quantity: {
            value: '10.5',
            uomId: '88888888-8888-4888-8888-888888888888',
          },
        },
      ],
    },
  };
}

function setup() {
  let sequence = 0;
  const repo = createInMemoryPurchaseOrderDraftRepo();
  const handler = createPurchaseOrderCreateDraftHandler({
    repo,
    clock: () => new Date('2024-03-01T10:00:00.000Z'),
    idGenerator: () => {
      sequence += 1;
      return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
    },
  });
  return { handler, repo };
}

describe('purchase.order.createDraft', () => {
  it('creates a draft and persists a completed receipt', async () => {
    const { handler, repo } = setup();

    const result = await handler.handle(makeRequest('idem-create-1'));

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.value.status).toBe('completed');
    expect(result.value.result.state).toBe('draft');
    expect(result.value.result.draftVersion).toBe(1);
    expect(result.value.receipt.commandCode).toBe('purchase.order.createDraft');
    expect(result.value.receipt.resultKind).toBe('draft');
    expect(result.value.receipt.replayed).toBe(false);
    expect(result.value.receipt.completedAt).toBe('2024-03-01T10:00:00.000Z');
    expect(result.value.receipt.affectedObjects).toEqual([
      {
        objectType: 'purchase.order',
        objectId: result.value.result.draftId,
        version: 1,
      },
    ]);

    const stored = await repo.findByIdempotencyKey('idem-create-1');
    expect(stored).toBeDefined();
    expect(stored?.response.result.draftId).toBe(result.value.result.draftId);
    expect(stored?.response.receipt.replayed).toBe(false);
  });

  it('rejects invalid input with INVALID_INPUT and detailed errors', async () => {
    const { handler } = setup();
    const invalid = makeRequest('idem-invalid');
    const payload = invalid.payload as Record<string, unknown>;
    payload.currencyCode = 'usd';
    payload.lines = [];

    const result = await handler.handle(invalid);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('INVALID_INPUT');
    const details = result.error.details.join(' ');
    expect(details).toContain('payload.currencyCode');
    expect(details).toContain('payload.lines');
  });

  it('replays a duplicate submission without creating a second draft', async () => {
    const { handler, repo } = setup();

    const first = await handler.handle(makeRequest('idem-replay'));
    const second = await handler.handle(makeRequest('idem-replay'));

    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }

    expect(second.value.receipt.replayed).toBe(true);
    expect(second.value.receipt.receiptId).toBe(first.value.receipt.receiptId);
    expect(second.value.result.draftId).toBe(first.value.result.draftId);
    expect(second.value.result.draftVersion).toBe(1);

    const stored = await repo.findByIdempotencyKey('idem-replay');
    expect(stored).toBeDefined();
    expect(stored?.response.receipt.replayed).toBe(false);
  });

  it('rejects an idempotency key reused with a different payload', async () => {
    const { handler } = setup();

    const first = await handler.handle(makeRequest('idem-conflict'));
    expect(first.ok).toBe(true);

    const conflicting = makeRequest('idem-conflict');
    conflicting.reason = 'changed after approval';

    const second = await handler.handle(conflicting);

    expect(second.ok).toBe(false);
    if (second.ok) {
      return;
    }
    expect(second.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
