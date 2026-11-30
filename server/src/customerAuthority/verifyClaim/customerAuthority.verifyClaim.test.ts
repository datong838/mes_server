import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  FixedClock,
  InMemoryClaimRepo,
  InMemoryIdempotencyStore,
  verifyClaim,
  type ClaimRecord,
  type VerifyClaimDeps,
} from './customerAuthority.verifyClaim.handler.js';

const TOKEN = 'claim-token-abc123';
const TOKEN_HASH = createHash('sha256').update(TOKEN, 'utf8').digest('hex');
const NOW = new Date('2024-06-01T12:00:00.000Z');

function makeDeps(seed: ClaimRecord[] = []): VerifyClaimDeps {
  return {
    repo: new InMemoryClaimRepo(seed),
    idempotency: new InMemoryIdempotencyStore(),
    clock: new FixedClock(NOW),
  };
}

function pendingClaim(overrides: Partial<ClaimRecord> = {}): ClaimRecord {
  return {
    claimId: 'claim-1',
    tenantId: 'tenant-1',
    customerId: 'cust-1',
    claimTokenHash: TOKEN_HASH,
    status: 'PENDING',
    verifiedAt: null,
    ...overrides,
  };
}

const validRequest = {
  tenantId: 'tenant-1',
  customerId: 'cust-1',
  claimId: 'claim-1',
  claimToken: TOKEN,
};

describe('customerAuthority.verifyClaim', () => {
  it('verifies a pending claim on the happy path', async () => {
    const deps = makeDeps([pendingClaim()]);
    const result = await verifyClaim(validRequest, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('VERIFIED');
    expect(result.data.verified).toBe(true);
    expect(result.data.verifiedAt).toBe(NOW.toISOString());
    expect(result.data.claimId).toBe('claim-1');
    expect(result.data.customerId).toBe('cust-1');
    expect(result.data.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps([pendingClaim()]);
    const missing = await verifyClaim({ tenantId: 'tenant-1' }, deps);
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badToken = await verifyClaim({ ...validRequest, claimToken: 'short' }, deps);
    expect(badToken.ok).toBe(false);
    if (badToken.ok) return;
    expect(badToken.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await verifyClaim(null, deps);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission', async () => {
    const deps = makeDeps([pendingClaim()]);
    const first = await verifyClaim(validRequest, deps);
    const second = await verifyClaim(validRequest, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
    expect(second.data.status).toBe('VERIFIED');
  });

  it('returns NOT_FOUND for unknown claim', async () => {
    const deps = makeDeps([]);
    const result = await verifyClaim(validRequest, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('returns CLAIM_MISMATCH when token does not match', async () => {
    const deps = makeDeps([pendingClaim()]);
    const result = await verifyClaim({ ...validRequest, claimToken: 'wrong-token-xyz' }, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('CLAIM_MISMATCH');
  });

  it('reports ALREADY_VERIFIED for a previously verified claim', async () => {
    const deps = makeDeps([
      pendingClaim({ status: 'VERIFIED', verifiedAt: '2024-05-01T00:00:00.000Z' }),
    ]);
    const result = await verifyClaim(validRequest, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('ALREADY_VERIFIED');
    expect(result.data.verifiedAt).toBe('2024-05-01T00:00:00.000Z');
  });
});
