import { describe, expect, it } from 'vitest';
import {
  createRuleEvaluationRunGetHandler,
  type RuleEvaluationRunGetQuery,
  type RuleEvaluationRunRecord,
  type RuleEvaluationRunRepo,
} from './ruleEvaluation.run.get.handler.js';

function makeRecord(overrides: Partial<RuleEvaluationRunRecord> = {}): RuleEvaluationRunRecord {
  return {
    tenantId: 'tenant-a',
    runId: 'run-1',
    bizDate: '2024-05-01',
    ruleSetId: 'ruleset-1',
    status: 'succeeded',
    evaluatedCount: 10,
    failedCount: 0,
    startedAt: '2024-05-01T00:00:00.000Z',
    finishedAt: '2024-05-01T00:00:05.000Z',
    createdAt: '2024-05-01T00:00:00.000Z',
    updatedAt: '2024-05-01T00:00:05.000Z',
    ...overrides,
  };
}

function makeRepo(store: RuleEvaluationRunRecord[]): RuleEvaluationRunRepo {
  return {
    async findByTenantRunAndDate(tenantId, runId, bizDate) {
      const hit = store.find(
        (r) => r.tenantId === tenantId && r.runId === runId && r.bizDate === bizDate,
      );
      return hit ?? null;
    },
  };
}

const validQuery: RuleEvaluationRunGetQuery = {
  tenantId: 'tenant-a',
  runId: 'run-1',
  bizDate: '2024-05-01',
};

describe('ruleEvaluation.run.get handler', () => {
  it('returns the run on the happy path', async () => {
    const handler = createRuleEvaluationRunGetHandler({ repo: makeRepo([makeRecord()]) });
    const res = await handler(validQuery);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.run.runId).toBe('run-1');
      expect(res.data.run.tenantId).toBe('tenant-a');
      expect(res.data.run.bizDate).toBe('2024-05-01');
    }
  });

  it('rejects invalid arguments', async () => {
    const handler = createRuleEvaluationRunGetHandler({ repo: makeRepo([makeRecord()]) });
    const badTenant = await handler({ ...validQuery, tenantId: '' });
    expect(badTenant.ok).toBe(false);
    if (!badTenant.ok) expect(badTenant.error.code).toBe('INVALID_ARGUMENT');

    const badDate = await handler({ ...validQuery, bizDate: '2024-13-40' });
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.error.code).toBe('INVALID_ARGUMENT');

    const badRun = await handler({ ...validQuery, runId: 'bad id!' });
    expect(badRun.ok).toBe(false);
    if (!badRun.ok) expect(badRun.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated reads and returns NOT_FOUND for missing run', async () => {
    const handler = createRuleEvaluationRunGetHandler({ repo: makeRepo([makeRecord()]) });
    const first = await handler(validQuery);
    const second = await handler(validQuery);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.run).toEqual(first.data.run);
    }

    const missing = await handler({ ...validQuery, runId: 'run-404' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('NOT_FOUND');
  });

  it('does not leak across tenants or partitions', async () => {
    const handler = createRuleEvaluationRunGetHandler({ repo: makeRepo([makeRecord()]) });
    const otherTenant = await handler({ ...validQuery, tenantId: 'tenant-b' });
    expect(otherTenant.ok).toBe(false);
    if (!otherTenant.ok) expect(otherTenant.error.code).toBe('NOT_FOUND');

    const otherDate = await handler({ ...validQuery, bizDate: '2024-05-02' });
    expect(otherDate.ok).toBe(false);
    if (!otherDate.ok) expect(otherDate.error.code).toBe('NOT_FOUND');
  });
});
