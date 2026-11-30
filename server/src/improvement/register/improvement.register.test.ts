import { describe, expect, it } from 'vitest';
import {
  InMemoryImprovementRepo,
  registerImprovement,
  type ImprovementRegisterRequest,
} from './improvement.register.handler.js';

function baseRequest(overrides: Partial<ImprovementRegisterRequest> = {}): ImprovementRegisterRequest {
  return {
    title: 'Reduce rework on line A',
    description: 'Introduce poka-yoke fixture to cut rework rate.',
    category: 'quality',
    proposerId: 'user-001',
    departmentId: 'dept-prod',
    expectedBenefit: 'rework rate -15%',
    idempotencyKey: 'idem-001',
    ...overrides,
  };
}

function fixedDeps() {
  const repo = new InMemoryImprovementRepo();
  let counter = 0;
  return {
    repo,
    deps: {
      repo,
      now: () => new Date('2024-01-01T00:00:00.000Z'),
      newId: () => `imp-${++counter}`,
    },
  };
}

describe('improvement.register handler', () => {
  it('registers a valid improvement (happy path)', async () => {
    const { deps } = fixedDeps();
    const res = await registerImprovement(baseRequest(), deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.status).toBe('registered');
    expect(res.value.improvementId).toBe('imp-1');
    expect(res.value.createdAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.value.idempotentReplay).toBe(false);
  });

  it('rejects invalid input (missing field / bad category)', async () => {
    const { deps } = fixedDeps();

    const missing = await registerImprovement(
      { ...baseRequest(), title: '' },
      deps,
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('MISSING_FIELD');
      expect(missing.error.details?.['field']).toBe('title');
    }

    const badCategory = await registerImprovement(
      { ...baseRequest(), category: 'unknown' },
      deps,
    );
    expect(badCategory.ok).toBe(false);
    if (!badCategory.ok) {
      expect(badCategory.error.code).toBe('INVALID_CATEGORY');
    }

    const notObject = await registerImprovement('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission', async () => {
    const { deps } = fixedDeps();
    const first = await registerImprovement(baseRequest(), deps);
    const second = await registerImprovement(baseRequest(), deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.value.improvementId).toBe(first.value.improvementId);
    expect(second.value.idempotentReplay).toBe(true);
    expect(first.value.idempotentReplay).toBe(false);
  });
});
