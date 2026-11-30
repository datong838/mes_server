import { describe, expect, it } from 'vitest';
import {
  ApproveAllowanceHandler,
  InMemoryAllowanceRepo,
  InMemoryIdempotencyStore,
  type AllowanceRecord,
} from './commercial.approveAllowance.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function makeHandler(seed: AllowanceRecord[] = []): ApproveAllowanceHandler {
  return new ApproveAllowanceHandler({
    repo: new InMemoryAllowanceRepo(seed),
    idempotency: new InMemoryIdempotencyStore(),
    now: () => FIXED_NOW,
  });
}

function pendingAllowance(allowanceId = 'ALW-001'): AllowanceRecord {
  return {
    allowanceId,
    status: 'pending',
    approverId: null,
    comment: null,
    updatedAt: '2023-12-31T00:00:00.000Z',
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    allowanceId: 'ALW-001',
    approverId: 'USR-777',
    decision: 'approve',
    comment: 'looks good',
    idempotencyKey: 'idem-key-0001',
    ...overrides,
  };
}

describe('commercial.approveAllowance handler', () => {
  it('approves a pending allowance on the happy path', async () => {
    const handler = makeHandler([pendingAllowance()]);
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.allowanceId).toBe('ALW-001');
    expect(result.value.status).toBe('approved');
    expect(result.value.approverId).toBe('USR-777');
    expect(result.value.comment).toBe('looks good');
    expect(result.value.updatedAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.idempotentReplay).toBe(false);
  });

  it('rejects a pending allowance when decision is reject', async () => {
    const handler = makeHandler([pendingAllowance()]);
    const result = await handler.handle(validRequest({ decision: 'reject', comment: undefined }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('rejected');
    expect(result.value.comment).toBeNull();
  });

  it('returns INVALID_ARGUMENT for malformed input', async () => {
    const handler = makeHandler([pendingAllowance()]);

    const notObject = await handler.handle('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const badDecision = await handler.handle(validRequest({ decision: 'maybe' }));
    expect(badDecision.ok).toBe(false);
    if (!badDecision.ok) {
      expect(badDecision.error.code).toBe('INVALID_ARGUMENT');
      expect(badDecision.error.details).toEqual({ field: 'decision' });
    }

    const badKey = await handler.handle(validRequest({ idempotencyKey: 'short' }));
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.error.code).toBe('INVALID_ARGUMENT');

    const longComment = await handler.handle(validRequest({ comment: 'x'.repeat(501) }));
    expect(longComment.ok).toBe(false);
    if (!longComment.ok) expect(longComment.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const handler = makeHandler([pendingAllowance()]);
    const first = await handler.handle(validRequest());
    const second = await handler.handle(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.status).toBe(first.value.status);
    expect(second.value.updatedAt).toBe(first.value.updatedAt);
  });

  it('returns ALLOWANCE_NOT_FOUND for unknown allowance', async () => {
    const handler = makeHandler([]);
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('ALLOWANCE_NOT_FOUND');
  });

  it('returns ALLOWANCE_ALREADY_DECIDED for non-pending allowance', async () => {
    const decided: AllowanceRecord = {
      ...pendingAllowance(),
      status: 'approved',
      approverId: 'USR-111',
      updatedAt: '2023-12-31T12:00:00.000Z',
    };
    const handler = makeHandler([decided]);
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('ALLOWANCE_ALREADY_DECIDED');
  });

  it('returns IDEMPOTENCY_CONFLICT when key is reused for another allowance', async () => {
    const handler = makeHandler([pendingAllowance('ALW-001'), pendingAllowance('ALW-002')]);
    const first = await handler.handle(validRequest({ allowanceId: 'ALW-001' }));
    expect(first.ok).toBe(true);

    const conflict = await handler.handle(validRequest({ allowanceId: 'ALW-002' }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
