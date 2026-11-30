import { describe, expect, it, beforeEach } from 'vitest';
import {
  RuleError,
  createInMemoryDeps,
  withdrawSubmission,
  type Clock,
  type HandlerDeps,
  type InMemoryStore,
  type RuleRecord,
} from './rule.withdrawSubmission.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function makeClock(): Clock {
  return { now: () => FIXED_NOW };
}

function seedRule(store: InMemoryStore, overrides: Partial<RuleRecord> = {}): RuleRecord {
  const rule: RuleRecord = {
    ruleId: 'rule-001',
    tenantId: 'tenant-a',
    status: 'SUBMITTED',
    version: 3,
    updatedAt: FIXED_NOW.toISOString(),
    ...overrides,
  };
  store.rules.set(`${rule.tenantId}::${rule.ruleId}`, rule);
  return rule;
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ruleId: 'rule-001',
    tenantId: 'tenant-a',
    operatorId: 'user-42',
    idempotencyKey: 'idem-key-0001',
    reason: 'need to fix typo',
    ...overrides,
  };
}

describe('rule.withdrawSubmission', () => {
  let store: InMemoryStore;
  let deps: HandlerDeps;

  beforeEach(() => {
    store = { rules: new Map(), idempotency: new Map() };
    deps = createInMemoryDeps(store, makeClock());
  });

  it('withdraws a submitted rule (happy path)', async () => {
    seedRule(store);
    const resp = await withdrawSubmission(deps, validRequest());
    expect(resp.ruleId).toBe('rule-001');
    expect(resp.status).toBe('WITHDRAWN');
    expect(resp.version).toBe(4);
    expect(resp.withdrawnAt).toBe(FIXED_NOW.toISOString());
    expect(resp.idempotentReplay).toBe(false);

    const persisted = store.rules.get('tenant-a::rule-001');
    expect(persisted?.status).toBe('WITHDRAWN');
    expect(persisted?.version).toBe(4);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    seedRule(store);
    await expect(withdrawSubmission(deps, null)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      status: 400,
    });
    await expect(
      withdrawSubmission(deps, validRequest({ ruleId: '' })),
    ).rejects.toBeInstanceOf(RuleError);
    await expect(
      withdrawSubmission(deps, validRequest({ idempotencyKey: 'short' })),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      withdrawSubmission(deps, validRequest({ reason: 123 })),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('is idempotent on duplicate submission', async () => {
    seedRule(store);
    const first = await withdrawSubmission(deps, validRequest());
    const second = await withdrawSubmission(deps, validRequest());
    expect(second.idempotentReplay).toBe(true);
    expect(second.ruleId).toBe(first.ruleId);
    expect(second.version).toBe(first.version);
    expect(second.withdrawnAt).toBe(first.withdrawnAt);
    expect(store.rules.get('tenant-a::rule-001')?.version).toBe(4);
  });

  it('rejects idempotency key reuse with different ruleId', async () => {
    seedRule(store);
    seedRule(store, { ruleId: 'rule-002' });
    await withdrawSubmission(deps, validRequest());
    await expect(
      withdrawSubmission(deps, validRequest({ ruleId: 'rule-002' })),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', status: 409 });
  });

  it('rejects withdrawal when rule is not SUBMITTED', async () => {
    seedRule(store, { status: 'DRAFT' });
    await expect(withdrawSubmission(deps, validRequest())).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
      status: 409,
    });
  });

  it('returns RULE_NOT_FOUND for unknown rule', async () => {
    await expect(withdrawSubmission(deps, validRequest())).rejects.toMatchObject({
      code: 'RULE_NOT_FOUND',
      status: 404,
    });
  });
});
