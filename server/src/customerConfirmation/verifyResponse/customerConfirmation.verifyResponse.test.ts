import { describe, it, expect, beforeEach } from 'vitest';
import {
  InMemoryConfirmationRepo,
  createVerifyResponseHandler,
  fingerprintRequest,
  type ConfirmationRecord,
  type VerifyResponseRequest,
} from './customerConfirmation.verifyResponse.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function seedRecord(overrides: Partial<ConfirmationRecord> = {}): ConfirmationRecord {
  return {
    confirmationId: 'conf-001',
    customerId: 'cust-001',
    status: 'pending',
    decision: null,
    respondedAt: null,
    comment: null,
    idempotencyKey: null,
    ...overrides,
  };
}

function validRequest(overrides: Partial<VerifyResponseRequest> = {}): VerifyResponseRequest {
  return {
    confirmationId: 'conf-001',
    customerId: 'cust-001',
    decision: 'confirmed',
    comment: 'looks good',
    idempotencyKey: 'idem-key-0001',
    ...overrides,
  };
}

describe('customerConfirmation.verifyResponse', () => {
  let repo: InMemoryConfirmationRepo;
  let handler: ReturnType<typeof createVerifyResponseHandler>;

  beforeEach(() => {
    repo = new InMemoryConfirmationRepo();
    repo.seed(seedRecord());
    handler = createVerifyResponseHandler({ repo, now: () => FIXED_NOW });
  });

  it('verifies a pending confirmation (happy path)', async () => {
    const res = await handler(validRequest());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.confirmationId).toBe('conf-001');
    expect(res.data.decision).toBe('confirmed');
    expect(res.data.status).toBe('verified');
    expect(res.data.respondedAt).toBe(FIXED_NOW.toISOString());
    expect(res.data.comment).toBe('looks good');
    expect(res.data.replayed).toBe(false);

    const stored = await repo.findById('conf-001');
    expect(stored?.status).toBe('verified');
    expect(stored?.idempotencyKey).toBe('idem-key-0001');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const badDecision = await handler(validRequest({ decision: 'maybe' as never }));
    expect(badDecision.ok).toBe(false);
    if (badDecision.ok) return;
    expect(badDecision.error.code).toBe('INVALID_ARGUMENT');
    expect(badDecision.error.details?.field).toBe('decision');

    const missingId = await handler({ customerId: 'cust-001', decision: 'confirmed', idempotencyKey: 'idem-key-0001' });
    expect(missingId.ok).toBe(false);
    if (missingId.ok) return;
    expect(missingId.error.code).toBe('INVALID_ARGUMENT');

    const shortKey = await handler(validRequest({ idempotencyKey: 'short' }));
    expect(shortKey.ok).toBe(false);
    if (shortKey.ok) return;
    expect(shortKey.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission with same idempotencyKey', async () => {
    const first = await handler(validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.replayed).toBe(false);

    const second = await handler(validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.replayed).toBe(true);
    expect(second.data.respondedAt).toBe(first.data.respondedAt);
    expect(second.data.decision).toBe(first.data.decision);
  });

  it('returns NOT_FOUND for unknown confirmation and CONFLICT for foreign customer', async () => {
    const missing = await handler(validRequest({ confirmationId: 'conf-404' }));
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('NOT_FOUND');

    const foreign = await handler(validRequest({ customerId: 'cust-999' }));
    expect(foreign.ok).toBe(false);
    if (foreign.ok) return;
    expect(foreign.error.code).toBe('CONFLICT');
  });

  it('produces a stable fingerprint for the same request', () => {
    const a = fingerprintRequest(validRequest());
    const b = fingerprintRequest(validRequest());
    const c = fingerprintRequest(validRequest({ decision: 'rejected' }));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
