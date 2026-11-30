import { describe, expect, it } from 'vitest';
import {
  InMemoryEnergyUsageRestrictRepo,
  energyUsageRestrict,
  validateEnergyUsageRestrictRequest,
  type EnergyUsageRestrictDeps,
} from './energy.usage.restrict.handler.js';

const FIXED_NOW = new Date('2024-05-01T00:00:00.000Z');

function makeDeps(): EnergyUsageRestrictDeps {
  let seq = 0;
  return {
    repo: new InMemoryEnergyUsageRestrictRepo(),
    now: () => FIXED_NOW,
    newId: () => `restriction-${++seq}`,
  };
}

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-a',
    meterId: 'meter-001',
    reason: 'overdue payment',
    operatorId: 'operator-1',
    requestId: 'req-001',
    ...overrides,
  };
}

describe('energy.usage.restrict', () => {
  it('creates a restriction on the happy path', async () => {
    const deps = makeDeps();
    const result = await energyUsageRestrict(validBody(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('RESTRICTED');
    expect(result.value.meterId).toBe('meter-001');
    expect(result.value.tenantId).toBe('tenant-a');
    expect(result.value.reason).toBe('overdue payment');
    expect(result.value.effectiveFrom).toBe(FIXED_NOW.toISOString());
    expect(result.value.createdAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.idempotentReplay).toBe(false);
    expect(result.value.restrictionId).toBe('restriction-1');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();

    const missingMeter = await energyUsageRestrict(validBody({ meterId: '' }), deps);
    expect(missingMeter.ok).toBe(false);
    if (!missingMeter.ok) {
      expect(missingMeter.error.code).toBe('INVALID_ARGUMENT');
      expect(missingMeter.error.details?.field).toBe('meterId');
    }

    const badReason = await energyUsageRestrict(validBody({ reason: '   ' }), deps);
    expect(badReason.ok).toBe(false);
    if (!badReason.ok) expect(badReason.error.code).toBe('INVALID_ARGUMENT');

    const badEffective = await energyUsageRestrict(validBody({ effectiveFrom: 'not-a-date' }), deps);
    expect(badEffective.ok).toBe(false);
    if (!badEffective.ok) expect(badEffective.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await energyUsageRestrict('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same requestId', async () => {
    const deps = makeDeps();
    const first = await energyUsageRestrict(validBody(), deps);
    const second = await energyUsageRestrict(validBody(), deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.restrictionId).toBe(first.value.restrictionId);
    expect(second.value.idempotentReplay).toBe(true);
    expect(first.value.idempotentReplay).toBe(false);
  });

  it('rejects a second restriction for the same meter with a different requestId', async () => {
    const deps = makeDeps();
    const first = await energyUsageRestrict(validBody(), deps);
    expect(first.ok).toBe(true);

    const second = await energyUsageRestrict(validBody({ requestId: 'req-002' }), deps);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('ALREADY_RESTRICTED');
      expect(second.error.details?.meterId).toBe('meter-001');
    }
  });

  it('validates and normalizes the request payload', () => {
    const ok = validateEnergyUsageRestrictRequest(validBody({ effectiveFrom: '2024-06-01T10:00:00Z' }), FIXED_NOW);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.effectiveFrom).toBe('2024-06-01T10:00:00.000Z');
      expect(ok.value.reason).toBe('overdue payment');
    }

    const bad = validateEnergyUsageRestrictRequest(validBody({ tenantId: '!' }), FIXED_NOW);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('INVALID_ARGUMENT');
  });
});
