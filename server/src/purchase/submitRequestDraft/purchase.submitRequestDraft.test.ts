import { describe, expect, it } from 'vitest';
import {
  createInMemoryPurchaseRequestRepo,
  createSubmitRequestDraftHandler,
  type Clock,
  type SubmitRequestDraftInput,
} from './purchase.submitRequestDraft.handler.js';

const fixedClock: Clock = { now: () => new Date('2024-05-01T10:00:00.000Z') };

function baseInput(overrides: Partial<SubmitRequestDraftInput> = {}): SubmitRequestDraftInput {
  return {
    tenantId: 'tenant_a',
    requesterId: 'user_1',
    requestId: 'req_1',
    expectedVersion: 1,
    idempotencyKey: 'idem-key-0001',
    ...overrides,
  };
}

function setup() {
  const repo = createInMemoryPurchaseRequestRepo([
    { tenantId: 'tenant_a', requesterId: 'user_1', requestId: 'req_1', version: 1 },
    { tenantId: 'tenant_a', requesterId: 'user_1', requestId: 'req_done', version: 3, status: 'SUBMITTED' },
  ]);
  const handler = createSubmitRequestDraftHandler({ repo, clock: fixedClock });
  return { repo, handler };
}

describe('purchase.submitRequestDraft handler', () => {
  it('submits a DRAFT request successfully (happy path)', async () => {
    const { handler } = setup();
    const result = await handler(baseInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.requestId).toBe('req_1');
    expect(result.data.status).toBe('SUBMITTED');
    expect(result.data.version).toBe(2);
    expect(result.data.submittedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(result.data.idempotentReplay).toBe(false);
  });

  it('rejects invalid payloads with INVALID_ARGUMENT', async () => {
    const { handler } = setup();
    const bad = await handler({ tenantId: '', requestId: 'req_1', expectedVersion: 0 });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.error.code).toBe('INVALID_ARGUMENT');
    expect(Array.isArray(bad.error.details?.['issues'])).toBe(true);

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission with the same key', async () => {
    const { handler } = setup();
    const first = await handler(baseInput());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(baseInput());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.submittedAt).toBe(first.data.submittedAt);
  });

  it('returns NOT_FOUND for unknown request and VERSION_CONFLICT for stale version', async () => {
    const { handler } = setup();
    const missing = await handler(baseInput({ requestId: 'req_missing' }));
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('NOT_FOUND');

    const stale = await handler(baseInput({ expectedVersion: 9, idempotencyKey: 'idem-key-0002' }));
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.error.code).toBe('VERSION_CONFLICT');
  });

  it('rejects submitting a non-DRAFT request and conflicting idempotency key', async () => {
    const { handler } = setup();
    const invalidState = await handler(
      baseInput({ requestId: 'req_done', expectedVersion: 3, idempotencyKey: 'idem-key-0003' }),
    );
    expect(invalidState.ok).toBe(false);
    if (invalidState.ok) return;
    expect(invalidState.error.code).toBe('INVALID_STATE');

    const first = await handler(baseInput({ idempotencyKey: 'idem-key-0004' }));
    expect(first.ok).toBe(true);
    const conflict = await handler(
      baseInput({ idempotencyKey: 'idem-key-0004', expectedVersion: 2 }),
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
