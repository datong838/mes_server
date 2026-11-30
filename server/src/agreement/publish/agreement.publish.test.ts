import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  publishAgreement,
  type AgreementRecord,
  type PublishDeps,
} from './agreement.publish.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function seedDraft(overrides: Partial<AgreementRecord> = {}): AgreementRecord {
  return {
    agreementId: 'agr_001',
    tenantId: 'tenant_001',
    title: 'Service Agreement',
    status: 'draft',
    version: 1,
    publishedAt: null,
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(seed: AgreementRecord[] = [seedDraft()]): PublishDeps {
  const deps = createInMemoryDeps(seed);
  return { ...deps, clock: { now: () => FIXED_NOW } };
}

const validRequest = {
  tenantId: 'tenant_001',
  agreementId: 'agr_001',
  expectedVersion: 1,
  idempotencyKey: 'idem-key-1',
  operatorId: 'user_001',
};

describe('agreement.publish', () => {
  it('publishes a draft agreement (happy path)', async () => {
    const deps = makeDeps();
    const result = await publishAgreement(validRequest, deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.agreementId).toBe('agr_001');
    expect(result.value.status).toBe('published');
    expect(result.value.version).toBe(2);
    expect(result.value.publishedAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.idempotentReplay).toBe(false);

    const stored = await deps.agreementRepo.findById('tenant_001', 'agr_001');
    expect(stored?.status).toBe('published');
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();

    const missing = await publishAgreement({ tenantId: 'tenant_001' }, deps);
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');
    expect(missing.error.details?.['fields']).toEqual(
      expect.arrayContaining(['agreementId', 'expectedVersion', 'idempotencyKey', 'operatorId']),
    );

    const badVersion = await publishAgreement({ ...validRequest, expectedVersion: -1 }, deps);
    expect(badVersion.ok).toBe(false);
    if (badVersion.ok) return;
    expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await publishAgreement(null, deps);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission', async () => {
    const deps = makeDeps();

    const first = await publishAgreement(validRequest, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await publishAgreement(validRequest, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.version).toBe(first.value.version);
    expect(second.value.publishedAt).toBe(first.value.publishedAt);

    const stored = await deps.agreementRepo.findById('tenant_001', 'agr_001');
    expect(stored?.version).toBe(2);
  });

  it('rejects version conflict and invalid state', async () => {
    const deps = makeDeps();

    const conflict = await publishAgreement({ ...validRequest, expectedVersion: 99 }, deps);
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('VERSION_CONFLICT');

    const archivedDeps = makeDeps([seedDraft({ status: 'archived' })]);
    const invalidState = await publishAgreement(validRequest, archivedDeps);
    expect(invalidState.ok).toBe(false);
    if (invalidState.ok) return;
    expect(invalidState.error.code).toBe('INVALID_STATE');
  });
});
