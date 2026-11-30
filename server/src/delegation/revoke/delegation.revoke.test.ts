import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  revokeDelegation,
  type DelegationRecord,
  type HandlerDeps,
} from './delegation.revoke.handler.js';

function seedRecord(overrides: Partial<DelegationRecord> = {}): DelegationRecord {
  return {
    delegationId: 'dlg-001',
    tenantId: 'tenant-a',
    delegatorId: 'user-owner',
    delegateeId: 'user-agent',
    status: 'active',
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
    version: 1,
    ...overrides,
  };
}

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-a',
    delegationId: 'dlg-001',
    operatorId: 'user-owner',
    reason: 'no longer needed',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('delegation.revoke handler', () => {
  it('revokes an active delegation (happy path)', async () => {
    const deps: HandlerDeps = createInMemoryDeps([seedRecord()]);
    const result = await revokeDelegation(baseRequest(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('revoked');
    expect(result.value.revokedBy).toBe('user-owner');
    expect(result.value.revokeReason).toBe('no longer needed');
    expect(result.value.revokedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.value.version).toBe(2);
    expect(result.value.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const missing = await revokeDelegation({ tenantId: 'tenant-a' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const badFormat = await revokeDelegation(baseRequest({ delegationId: 'bad id!' }), deps);
    expect(badFormat.ok).toBe(false);
    if (!badFormat.ok) {
      expect(badFormat.error.code).toBe('INVALID_ARGUMENT');
      expect(badFormat.error.details?.['field']).toBe('delegationId');
    }

    const longReason = await revokeDelegation(baseRequest({ reason: 'x'.repeat(600) }), deps);
    expect(longReason.ok).toBe(false);
    if (!longReason.ok) {
      expect(longReason.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission with same key', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const first = await revokeDelegation(baseRequest(), deps);
    expect(first.ok).toBe(true);
    const second = await revokeDelegation(baseRequest(), deps);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.version).toBe(first.value.version);
    expect(second.value.revokedAt).toBe(first.value.revokedAt);

    const conflict = await revokeDelegation(baseRequest({ reason: 'different reason' }), deps);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('returns DELEGATION_NOT_FOUND and FORBIDDEN for invalid targets', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const notFound = await revokeDelegation(baseRequest({ delegationId: 'dlg-missing' }), deps);
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('DELEGATION_NOT_FOUND');
    }

    const forbidden = await revokeDelegation(baseRequest({ operatorId: 'user-agent' }), deps);
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) {
      expect(forbidden.error.code).toBe('FORBIDDEN');
    }
  });
});
