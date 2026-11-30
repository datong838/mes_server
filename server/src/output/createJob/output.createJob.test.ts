import { describe, expect, it } from 'vitest';
import {
  InMemoryOutputJobRepo,
  outputCreateJobHandler,
  type CreateJobDeps,
} from './output.createJob.handler.js';

function makeDeps(): CreateJobDeps {
  let seq = 0;
  return {
    repo: new InMemoryOutputJobRepo(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `job-${++seq}`,
  };
}

const validBody = {
  tenantId: 'tenant-a',
  requestedBy: 'user-1',
  kind: 'report',
  payload: { reportId: 'r-1' },
  idempotencyKey: 'idem-1',
};

describe('output.createJob handler', () => {
  it('creates a job on the happy path', async () => {
    const deps = makeDeps();
    const res = await outputCreateJobHandler(validBody, deps);
    expect(res.status).toBe(201);
    expect(res.body.jobId).toBe('job-1');
    expect(res.body.status).toBe('queued');
    expect(res.body.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments with MISSING_FIELD', async () => {
    const deps = makeDeps();
    const res = await outputCreateJobHandler({ tenantId: 'tenant-a' }, deps);
    expect(res.status).toBe(400);
    const error = res.body.error as { code: string; details: { missing: string[] } };
    expect(error.code).toBe('MISSING_FIELD');
    expect(error.details.missing).toContain('requestedBy');
  });

  it('rejects unsupported kind', async () => {
    const deps = makeDeps();
    const res = await outputCreateJobHandler({ ...validBody, kind: 'unknown' }, deps);
    expect(res.status).toBe(400);
    expect((res.body.error as { code: string }).code).toBe('UNSUPPORTED_KIND');
  });

  it('is idempotent on duplicate submission', async () => {
    const deps = makeDeps();
    const first = await outputCreateJobHandler(validBody, deps);
    const second = await outputCreateJobHandler(validBody, deps);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.jobId).toBe(first.body.jobId);
    expect(second.body.idempotentReplay).toBe(true);
  });

  it('conflicts when idempotency key reused with different kind', async () => {
    const deps = makeDeps();
    await outputCreateJobHandler(validBody, deps);
    const res = await outputCreateJobHandler({ ...validBody, kind: 'export' }, deps);
    expect(res.status).toBe(409);
    expect((res.body.error as { code: string }).code).toBe('CONFLICT_IDEMPOTENCY');
  });
});
