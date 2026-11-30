import { describe, expect, it } from 'vitest';
import {
  InMemoryPartUseRepo,
  recordPartUse,
  validateRequest,
  type HandlerDeps,
} from './maintenance.recordPartUse.handler.js';

function buildDeps(): { deps: HandlerDeps; repo: InMemoryPartUseRepo } {
  const repo = new InMemoryPartUseRepo();
  repo.seedWorkOrder({ id: 'WO-1', status: 'IN_PROGRESS' });
  repo.seedPart({ id: 'PART-1', unit: 'pcs', stock: 100 });
  let counter = 0;
  const deps: HandlerDeps = {
    repo,
    now: () => new Date('2024-05-01T10:00:00.000Z'),
    newId: () => `rec-${++counter}`,
  };
  return { deps, repo };
}

const validInput = {
  workOrderId: 'WO-1',
  partId: 'PART-1',
  quantity: 3,
  operatorId: 'OP-9',
  idempotencyKey: 'idem-001',
};

describe('maintenance.recordPartUse', () => {
  it('records part usage on the happy path', async () => {
    const { deps, repo } = buildDeps();
    const result = await recordPartUse(validInput, deps);
    expect(result.ok).toBe(true);
    expect(result.data?.duplicated).toBe(false);
    expect(result.data?.record.recordId).toBe('rec-1');
    expect(result.data?.record.quantity).toBe(3);
    expect(result.data?.record.unit).toBe('pcs');
    expect(result.data?.record.usedAt).toBe('2024-05-01T10:00:00.000Z');
    const part = await repo.findPart('PART-1');
    expect(part?.stock).toBe(97);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { deps } = buildDeps();
    const result = await recordPartUse(
      { workOrderId: '', partId: 'PART-1', quantity: -1, operatorId: '', idempotencyKey: '' },
      deps,
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('INVALID_ARGUMENT');
    const details = result.error?.details as Record<string, string>;
    expect(details.workOrderId).toBeDefined();
    expect(details.quantity).toBeDefined();
    expect(details.operatorId).toBeDefined();
    expect(details.idempotencyKey).toBeDefined();
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { deps, repo } = buildDeps();
    const first = await recordPartUse(validInput, deps);
    const second = await recordPartUse(validInput, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.data?.duplicated).toBe(true);
    expect(second.data?.record.recordId).toBe(first.data?.record.recordId);
    const part = await repo.findPart('PART-1');
    expect(part?.stock).toBe(97);
  });

  it('returns NOT_FOUND when work order is missing', async () => {
    const { deps } = buildDeps();
    const result = await recordPartUse({ ...validInput, workOrderId: 'WO-X' }, deps);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('NOT_FOUND');
  });

  it('returns CONFLICT when stock is insufficient', async () => {
    const { deps } = buildDeps();
    const result = await recordPartUse({ ...validInput, quantity: 1000 }, deps);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('CONFLICT');
  });

  it('validateRequest accepts a well-formed payload', () => {
    const outcome = validateRequest({ ...validInput, usedAt: '2024-05-01T09:00:00Z' });
    expect(outcome.valid).toBe(true);
    expect(outcome.value?.quantity).toBe(3);
  });
});
