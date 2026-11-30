import { describe, expect, it } from 'vitest';
import {
  createResumeHandler,
  InMemoryExemptionBasisRepo,
  type ExemptionBasisRecord,
  type ResumeResponse,
} from './quality.exemptionBasis.resume.handler.js';

function seedRecord(overrides: Partial<ExemptionBasisRecord> = {}): ExemptionBasisRecord {
  return {
    id: 'eb-1',
    code: 'EB-001',
    name: '免检依据-001',
    status: 'suspended',
    version: 3,
    suspendedReason: 'audit hold',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildHandler(seed: ExemptionBasisRecord[] = [seedRecord()]) {
  const repo = new InMemoryExemptionBasisRepo(seed);
  let seq = 0;
  const handler = createResumeHandler({
    repo,
    now: () => new Date('2024-06-01T12:00:00.000Z'),
    newReceiptId: () => `receipt-${++seq}`,
  });
  return { handler, repo };
}

describe('quality.exemptionBasis.resume handler', () => {
  it('resumes a suspended exemption basis by id (normal path)', async () => {
    const { handler, repo } = buildHandler();
    const resp = await handler({ id: 'eb-1', idempotencyKey: 'idem-normal-1', operator: 'qa' });

    expect(resp.ok).toBe(true);
    if (!resp.ok) return;
    expect(resp.data.resultKind).toBe('resumed');
    expect(resp.data.receiptId).toBe('receipt-1');
    expect(resp.data.idempotencyKey).toBe('idem-normal-1');
    expect(resp.data.record.status).toBe('active');
    expect(resp.data.record.version).toBe(4);
    expect(resp.data.record.suspendedReason).toBeNull();
    expect(resp.data.record.updatedAt).toBe('2024-06-01T12:00:00.000Z');

    const persisted = await repo.findById('eb-1');
    expect(persisted?.status).toBe('active');
    expect(persisted?.version).toBe(4);
  });

  it('resolves record by code when id is absent', async () => {
    const { handler } = buildHandler();
    const resp = await handler({ code: 'EB-001', idempotencyKey: 'idem-code-1' });
    expect(resp.ok).toBe(true);
    if (!resp.ok) return;
    expect(resp.data.record.id).toBe('eb-1');
    expect(resp.data.record.status).toBe('active');
  });

  it('rejects invalid arguments', async () => {
    const { handler } = buildHandler();

    const nullBody = await handler(null);
    expect(nullBody.ok).toBe(false);
    if (!nullBody.ok) expect(nullBody.code).toBe('INVALID_ARGUMENT');

    const missingKey = await handler({ id: 'eb-1' });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.code).toBe('INVALID_ARGUMENT');

    const blankKey = await handler({ id: 'eb-1', idempotencyKey: '   ' });
    expect(blankKey.ok).toBe(false);
    if (!blankKey.ok) expect(blankKey.code).toBe('INVALID_ARGUMENT');

    const noTarget = await handler({ idempotencyKey: 'idem-x' });
    expect(noTarget.ok).toBe(false);
    if (!noTarget.ok) expect(noTarget.code).toBe('INVALID_ARGUMENT');

    const badOperator = await handler({ id: 'eb-1', idempotencyKey: 'idem-y', operator: 42 });
    expect(badOperator.ok).toBe(false);
    if (!badOperator.ok) expect(badOperator.code).toBe('INVALID_ARGUMENT');
  });

  it('returns NOT_FOUND for unknown record', async () => {
    const { handler } = buildHandler();
    const resp = await handler({ id: 'missing', idempotencyKey: 'idem-missing' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.code).toBe('NOT_FOUND');
  });

  it('rejects resume when record is not suspended', async () => {
    const { handler } = buildHandler([seedRecord({ status: 'draft' })]);
    const resp = await handler({ id: 'eb-1', idempotencyKey: 'idem-draft' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.code).toBe('INVALID_STATE');
  });

  it('is idempotent on duplicate submission', async () => {
    const { handler, repo } = buildHandler();
    const first = await handler({ id: 'eb-1', idempotencyKey: 'idem-dup-1' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler({ id: 'eb-1', idempotencyKey: 'idem-dup-1' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.record.version).toBe(first.data.record.version);

    const persisted = await repo.findById('eb-1');
    expect(persisted?.version).toBe(4);

    const stored: ResumeResponse | null = await repo.findReceipt('idem-dup-1');
    expect(stored?.receiptId).toBe(first.data.receiptId);
  });
});
