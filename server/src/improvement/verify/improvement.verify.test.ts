import { describe, expect, it } from 'vitest';
import {
  handleImprovementVerify,
  type ImprovementRecord,
  type ImprovementVerifyDeps,
  type ImprovementVerifyRepo,
  type VerificationRecord,
} from './improvement.verify.handler.js';

interface InMemoryRepo extends ImprovementVerifyRepo {
  improvements: Map<string, ImprovementRecord>;
  verifications: Map<string, VerificationRecord>;
}

function createRepo(seed: ImprovementRecord[] = []): InMemoryRepo {
  const improvements = new Map<string, ImprovementRecord>();
  for (const item of seed) {
    improvements.set(item.improvementId, { ...item });
  }
  const verifications = new Map<string, VerificationRecord>();
  return {
    improvements,
    verifications,
    async findImprovement(improvementId: string) {
      return improvements.get(improvementId) ?? null;
    },
    async findVerificationByIdempotencyKey(idempotencyKey: string) {
      for (const record of verifications.values()) {
        if (record.idempotencyKey === idempotencyKey) {
          return record;
        }
      }
      return null;
    },
    async saveVerification(record: VerificationRecord) {
      verifications.set(record.verificationId, { ...record });
    },
    async updateImprovementStatus(improvementId: string, status: 'verified' | 'rejected') {
      const current = improvements.get(improvementId);
      if (current) {
        improvements.set(improvementId, { ...current, status });
      }
    },
  };
}

function createDeps(repo: ImprovementVerifyRepo): ImprovementVerifyDeps {
  let counter = 0;
  return {
    repo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `ver-${++counter}`,
  };
}

const validRequest = {
  improvementId: 'imp-1',
  verifierId: 'user-1',
  decision: 'verified' as const,
  comment: 'looks good',
  idempotencyKey: 'idem-1',
};

describe('improvement.verify handler', () => {
  it('verifies a pending improvement (happy path)', async () => {
    const repo = createRepo([{ improvementId: 'imp-1', status: 'pending' }]);
    const result = await handleImprovementVerify(validRequest, createDeps(repo));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.verificationId).toBe('ver-1');
    expect(result.value.improvementId).toBe('imp-1');
    expect(result.value.decision).toBe('verified');
    expect(result.value.comment).toBe('looks good');
    expect(result.value.idempotent).toBe(false);
    expect(repo.improvements.get('imp-1')?.status).toBe('verified');
    expect(repo.verifications.size).toBe(1);
  });

  it('rejects invalid arguments', async () => {
    const repo = createRepo([{ improvementId: 'imp-1', status: 'pending' }]);
    const result = await handleImprovementVerify(
      { improvementId: '', verifierId: 'user-1', decision: 'maybe', idempotencyKey: '' },
      createDeps(repo),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(repo.verifications.size).toBe(0);
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const repo = createRepo([{ improvementId: 'imp-1', status: 'pending' }]);
    const deps = createDeps(repo);

    const first = await handleImprovementVerify(validRequest, deps);
    const second = await handleImprovementVerify(validRequest, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.verificationId).toBe(first.value.verificationId);
    expect(second.value.idempotent).toBe(true);
    expect(repo.verifications.size).toBe(1);
  });

  it('returns IMPROVEMENT_NOT_FOUND for unknown improvement', async () => {
    const repo = createRepo();
    const result = await handleImprovementVerify(validRequest, createDeps(repo));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('IMPROVEMENT_NOT_FOUND');
  });

  it('returns ALREADY_VERIFIED when improvement is not pending', async () => {
    const repo = createRepo([{ improvementId: 'imp-1', status: 'verified' }]);
    const result = await handleImprovementVerify(validRequest, createDeps(repo));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ALREADY_VERIFIED');
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused with different payload', async () => {
    const repo = createRepo([{ improvementId: 'imp-1', status: 'pending' }]);
    const deps = createDeps(repo);

    const first = await handleImprovementVerify(validRequest, deps);
    expect(first.ok).toBe(true);

    const conflict = await handleImprovementVerify(
      { ...validRequest, decision: 'rejected' },
      deps,
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
