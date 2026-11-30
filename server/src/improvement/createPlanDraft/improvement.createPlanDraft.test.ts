import { describe, expect, it } from 'vitest';
import {
  createPlanDraft,
  InMemoryPlanDraftRepo,
  type Clock,
  type IdGenerator,
} from './improvement.createPlanDraft.handler.js';

function makeDeps() {
  const repo = new InMemoryPlanDraftRepo();
  repo.seedImprovement({ tenantId: 't-1', improvementId: 'imp-1' });
  let counter = 0;
  const clock: Clock = { now: () => new Date('2024-05-01T10:00:00.000Z') };
  const idGenerator: IdGenerator = { next: () => `draft-${++counter}` };
  return { repo, clock, idGenerator };
}

const baseRequest = {
  tenantId: 't-1',
  improvementId: 'imp-1',
  title: 'Reduce defect rate',
  description: 'Plan to reduce defect rate by 20%',
  ownerId: 'u-9',
  dueDate: '2024-06-30',
  requestedBy: 'u-1',
  idempotencyKey: 'idem-1',
};

describe('improvement.createPlanDraft', () => {
  it('creates a plan draft on the happy path', async () => {
    const deps = makeDeps();
    const result = await createPlanDraft(baseRequest, deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.idempotentReplay).toBe(false);
    expect(result.value.planDraft).toMatchObject({
      planDraftId: 'draft-1',
      tenantId: 't-1',
      improvementId: 'imp-1',
      title: 'Reduce defect rate',
      status: 'draft',
      createdBy: 'u-1',
      createdAt: '2024-05-01T10:00:00.000Z',
    });
  });

  it('rejects invalid input with MISSING_FIELD / INVALID_DATE', async () => {
    const deps = makeDeps();

    const missing = await createPlanDraft({ ...baseRequest, title: '' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('MISSING_FIELD');
    }

    const badDate = await createPlanDraft({ ...baseRequest, dueDate: '2024-13-40' }, deps);
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.error.code).toBe('INVALID_DATE');
    }

    const notObject = await createPlanDraft(null, deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission', async () => {
    const deps = makeDeps();
    const first = await createPlanDraft(baseRequest, deps);
    const second = await createPlanDraft(baseRequest, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.planDraft.planDraftId).toBe(first.value.planDraft.planDraftId);
  });

  it('returns IMPROVEMENT_NOT_FOUND for unknown improvement', async () => {
    const deps = makeDeps();
    const result = await createPlanDraft({ ...baseRequest, improvementId: 'imp-x' }, deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('IMPROVEMENT_NOT_FOUND');
    }
  });
});
