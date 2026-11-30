import { describe, expect, it } from 'vitest';
import {
  InMemoryChargeRestrictRepo,
  handleEnergyChargeRestrict,
  type ChargeRestrictDeps,
} from './energy.charge.restrict.handler.js';

function makeDeps(): ChargeRestrictDeps {
  let seq = 0;
  return {
    repo: new InMemoryChargeRestrictRepo(),
    newId: () => `rst-${++seq}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

describe('energy.charge.restrict', () => {
  it('applies a restriction on the happy path', async () => {
    const deps = makeDeps();
    const result = await handleEnergyChargeRestrict(
      {
        action: 'apply',
        scope: 'session',
        targetId: 'sess-1',
        limitType: 'power_kw',
        limitValue: 7.5,
        reason: 'grid overload',
      },
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.code).toBe('OK');
    expect(result.data.status).toBe('active');
    expect(result.data.restrictId).toBe('rst-1');
    expect(result.data.limitValue).toBe(7.5);
    expect(result.data.idempotent).toBe(false);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();

    const notObject = await handleEnergyChargeRestrict(null, deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const badAction = await handleEnergyChargeRestrict(
      { action: 'nope', scope: 'session', targetId: 'sess-1' },
      deps,
    );
    expect(badAction.ok).toBe(false);
    if (!badAction.ok) {
      expect(badAction.error.code).toBe('INVALID_ARGUMENT');
    }

    const badLimit = await handleEnergyChargeRestrict(
      {
        action: 'apply',
        scope: 'session',
        targetId: 'sess-1',
        limitType: 'power_kw',
        limitValue: -1,
      },
      deps,
    );
    expect(badLimit.ok).toBe(false);
    if (!badLimit.ok) {
      expect(badLimit.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same requestId', async () => {
    const deps = makeDeps();
    const payload = {
      action: 'apply',
      scope: 'account',
      targetId: 'acct-9',
      limitType: 'energy_kwh',
      limitValue: 20,
      requestId: 'req-abc',
    };

    const first = await handleEnergyChargeRestrict(payload, deps);
    const second = await handleEnergyChargeRestrict(payload, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(second.data.restrictId).toBe(first.data.restrictId);
    expect(second.data.idempotent).toBe(true);
  });

  it('releases an active restriction and reports NOT_FOUND afterwards', async () => {
    const deps = makeDeps();
    const applied = await handleEnergyChargeRestrict(
      {
        action: 'apply',
        scope: 'session',
        targetId: 'sess-2',
        limitType: 'duration_min',
        limitValue: 30,
      },
      deps,
    );
    expect(applied.ok).toBe(true);

    const released = await handleEnergyChargeRestrict(
      { action: 'release', scope: 'session', targetId: 'sess-2' },
      deps,
    );
    expect(released.ok).toBe(true);
    if (released.ok) {
      expect(released.data.status).toBe('released');
    }

    const again = await handleEnergyChargeRestrict(
      { action: 'release', scope: 'session', targetId: 'sess-2' },
      deps,
    );
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.error.code).toBe('NOT_FOUND');
    }
  });
});
