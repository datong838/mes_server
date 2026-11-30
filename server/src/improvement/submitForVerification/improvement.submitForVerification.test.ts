import { describe, expect, it } from 'vitest';
import {
  InMemoryImprovementRepo,
  submitForVerificationHandler,
  type ImprovementRecord,
  type SubmitForVerificationResponse,
} from './improvement.submitForVerification.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function makeRecord(overrides: Partial<ImprovementRecord> = {}): ImprovementRecord {
  return {
    id: 'imp-1',
    tenantId: 'tenant-1',
    title: 'Reduce scrap rate',
    description: 'Improve line 3 scrap rate',
    status: 'draft',
    submittedBy: '',
    submittedAt: null,
    verificationRequestedAt: null,
    version: 1,
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(record: ImprovementRecord = makeRecord()): {
  repo: InMemoryImprovementRepo;
  clock: { now: () => Date };
} {
  const repo = new InMemoryImprovementRepo();
  repo.seed(record);
  return { repo, clock: { now: () => FIXED_NOW } };
}

describe('improvement.submitForVerification', () => {
  it('submits a draft improvement for verification (happy path)', async () => {
    const deps = makeDeps();
    const result = await submitForVerificationHandler(
      {
        improvementId: 'imp-1',
        tenantId: 'tenant-1',
        actorId: 'user-1',
        comment: 'ready for QA',
      },
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('in_verification');
    expect(result.value.version).toBe(2);
    expect(result.value.verificationRequestedAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.idempotentReplay).toBe(false);

    const stored = await deps.repo.findById('tenant-1', 'imp-1');
    expect(stored?.status).toBe('in_verification');
    expect(stored?.submittedBy).toBe('user-1');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();

    const missing = await submitForVerificationHandler({ tenantId: 'tenant-1', actorId: 'u' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
      expect(missing.error.details?.field).toBe('improvementId');
    }

    const badComment = await submitForVerificationHandler(
      {
        improvementId: 'imp-1',
        tenantId: 'tenant-1',
        actorId: 'user-1',
        comment: 'x'.repeat(2001),
      },
      deps,
    );
    expect(badComment.ok).toBe(false);
    if (!badComment.ok) {
      expect(badComment.error.code).toBe('INVALID_ARGUMENT');
      expect(badComment.error.details?.field).toBe('comment');
    }

    const notObject = await submitForVerificationHandler('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission with the same idempotency key', async () => {
    const deps = makeDeps();
    const payload = {
      improvementId: 'imp-1',
      tenantId: 'tenant-1',
      actorId: 'user-1',
      idempotencyKey: 'idem-abc',
    };

    const first = await submitForVerificationHandler(payload, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const firstValue: SubmitForVerificationResponse = first.value;
    expect(firstValue.idempotentReplay).toBe(false);

    const second = await submitForVerificationHandler(payload, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.version).toBe(firstValue.version);
    expect(second.value.verificationRequestedAt).toBe(firstValue.verificationRequestedAt);

    const stored = await deps.repo.findById('tenant-1', 'imp-1');
    expect(stored?.version).toBe(2);
  });

  it('returns NOT_FOUND for unknown improvement', async () => {
    const deps = makeDeps();
    const result = await submitForVerificationHandler(
      { improvementId: 'missing', tenantId: 'tenant-1', actorId: 'user-1' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });

  it('returns CONFLICT when already in verification', async () => {
    const deps = makeDeps(makeRecord({ status: 'in_verification' }));
    const result = await submitForVerificationHandler(
      { improvementId: 'imp-1', tenantId: 'tenant-1', actorId: 'user-1' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CONFLICT');
    }
  });
});
