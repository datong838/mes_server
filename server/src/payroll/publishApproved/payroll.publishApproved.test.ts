import { describe, expect, it } from 'vitest';
import {
  publishApproved,
  type PayrollBatchRecord,
  type PayrollPublishRepo,
  type PublishAuditRecord,
} from './payroll.publishApproved.handler.js';

interface FakeRepoState {
  batches: Map<string, PayrollBatchRecord>;
  audits: PublishAuditRecord[];
  markPublishedCalls: number;
}

function key(tenantId: string, batchId: string): string {
  return `${tenantId}::${batchId}`;
}

function makeRepo(initial: PayrollBatchRecord[]): {
  repo: PayrollPublishRepo;
  state: FakeRepoState;
} {
  const state: FakeRepoState = {
    batches: new Map(initial.map((b) => [key(b.tenantId, b.batchId), { ...b }])),
    audits: [],
    markPublishedCalls: 0,
  };

  const repo: PayrollPublishRepo = {
    async findBatch(tenantId, batchId) {
      const found = state.batches.get(key(tenantId, batchId));
      return found ? { ...found } : null;
    },
    async markPublished(tenantId, batchId, expectedVersion, publishedAt) {
      state.markPublishedCalls += 1;
      const found = state.batches.get(key(tenantId, batchId));
      if (!found || found.version !== expectedVersion) {
        return null;
      }
      const next: PayrollBatchRecord = {
        ...found,
        status: 'PUBLISHED',
        publishedAt,
        version: found.version + 1,
      };
      state.batches.set(key(tenantId, batchId), next);
      return { ...next };
    },
    async insertAudit(record) {
      state.audits.push({ ...record });
    },
    async findAuditByBatch(tenantId, batchId) {
      const found = state.audits.find(
        (a) => a.tenantId === tenantId && a.batchId === batchId,
      );
      return found ? { ...found } : null;
    },
  };

  return { repo, state };
}

function approvedBatch(overrides: Partial<PayrollBatchRecord> = {}): PayrollBatchRecord {
  return {
    batchId: 'batch-1',
    tenantId: 'tenant-1',
    period: '2025-01',
    status: 'APPROVED',
    approvedBy: 'user-approver',
    approvedAt: '2025-01-31T10:00:00.000Z',
    publishedAt: null,
    version: 1,
    ...overrides,
  };
}

const fixedNow = () => new Date('2025-02-01T00:00:00.000Z');
let idSeq = 0;
const fixedId = () => `id-${++idSeq}`;

function resetIds(): void {
  idSeq = 0;
}

describe('payroll.publishApproved', () => {
  it('正常路径：APPROVED 批次发布成功并写入审计', async () => {
    resetIds();
    const { repo, state } = makeRepo([approvedBatch()]);

    const result = await publishApproved(
      { tenantId: 'tenant-1', batchId: 'batch-1', operatorId: 'user-op', comment: 'ok' },
      { repo, now: fixedNow, newId: fixedId },
    );

    expect(result.ok).toBe(true);
    expect(result.data?.status).toBe('PUBLISHED');
    expect(result.data?.publishedAt).toBe('2025-02-01T00:00:00.000Z');
    expect(result.data?.auditId).toBe('id-1');
    expect(state.markPublishedCalls).toBe(1);
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]?.action).toBe('PUBLISH_APPROVED');
    expect(state.audits[0]?.comment).toBe('ok');
    expect(state.batches.get(key('tenant-1', 'batch-1'))?.status).toBe('PUBLISHED');
  });

  it('参数非法：缺少 batchId 返回 INVALID_ARGUMENT 且不触达 repo', async () => {
    resetIds();
    const { repo, state } = makeRepo([approvedBatch()]);

    const result = await publishApproved(
      { tenantId: 'tenant-1', operatorId: 'user-op' },
      { repo, now: fixedNow, newId: fixedId },
    );

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('INVALID_ARGUMENT');
    expect(state.markPublishedCalls).toBe(0);
    expect(state.audits).toHaveLength(0);
  });

  it('参数非法：非对象入参返回 INVALID_ARGUMENT', async () => {
    resetIds();
    const { repo } = makeRepo([approvedBatch()]);

    const result = await publishApproved('not-an-object', {
      repo,
      now: fixedNow,
      newId: fixedId,
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交（幂等）：已发布批次再次发布不重复写审计', async () => {
    resetIds();
    const { repo, state } = makeRepo([approvedBatch()]);

    const first = await publishApproved(
      { tenantId: 'tenant-1', batchId: 'batch-1', operatorId: 'user-op' },
      { repo, now: fixedNow, newId: fixedId },
    );
    expect(first.ok).toBe(true);
    const firstAuditId = first.data?.auditId;

    const second = await publishApproved(
      { tenantId: 'tenant-1', batchId: 'batch-1', operatorId: 'user-op' },
      { repo, now: fixedNow, newId: fixedId },
    );

    expect(second.ok).toBe(true);
    expect(second.data?.status).toBe('PUBLISHED');
    expect(second.data?.auditId).toBe(firstAuditId);
    expect(state.markPublishedCalls).toBe(1);
    expect(state.audits).toHaveLength(1);
  });

  it('状态非法：DRAFT 批次返回 INVALID_STATUS', async () => {
    resetIds();
    const { repo } = makeRepo([approvedBatch({ status: 'DRAFT' })]);

    const result = await publishApproved(
      { tenantId: 'tenant-1', batchId: 'batch-1', operatorId: 'user-op' },
      { repo, now: fixedNow, newId: fixedId },
    );

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('INVALID_STATUS');
  });

  it('批次不存在：返回 BATCH_NOT_FOUND', async () => {
    resetIds();
    const { repo } = makeRepo([]);

    const result = await publishApproved(
      { tenantId: 'tenant-1', batchId: 'missing', operatorId: 'user-op' },
      { repo, now: fixedNow, newId: fixedId },
    );

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('BATCH_NOT_FOUND');
  });
});
