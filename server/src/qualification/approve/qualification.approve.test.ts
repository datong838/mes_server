import { describe, expect, it } from 'vitest';
import {
  InMemoryIdempotencyRepo,
  InMemoryQualificationRepo,
  createQualificationApproveHandler,
  type QualificationRecord,
} from './qualification.approve.handler.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const QUAL = '22222222-2222-4222-8222-222222222222';
const OPERATOR = '33333333-3333-4333-8333-333333333333';
const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function seedRecord(overrides: Partial<QualificationRecord> = {}): QualificationRecord {
  return {
    id: QUAL,
    tenantId: TENANT,
    subjectId: '44444444-4444-4444-8444-444444444444',
    status: 'pending',
    approvedBy: null,
    approvedAt: null,
    remark: null,
    version: 1,
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function buildHandler(seed: QualificationRecord[] = [seedRecord()]) {
  return createQualificationApproveHandler({
    qualificationRepo: new InMemoryQualificationRepo(seed),
    idempotencyRepo: new InMemoryIdempotencyRepo(),
    now: () => FIXED_NOW,
  });
}

function validInput(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT,
    qualificationId: QUAL,
    operatorId: OPERATOR,
    idempotencyKey: 'idem-key-1',
    remark: '资料齐全，通过',
    ...overrides,
  };
}

describe('qualification.approve handler', () => {
  it('正常路径：pending 记录审批通过并返回 approved', async () => {
    const handler = buildHandler();
    const res = await handler(validInput());

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.qualificationId).toBe(QUAL);
    expect(res.data.status).toBe('approved');
    expect(res.data.approvedBy).toBe(OPERATOR);
    expect(res.data.approvedAt).toBe(FIXED_NOW.toISOString());
    expect(res.data.version).toBe(2);
    expect(res.data.idempotentReplay).toBe(false);
  });

  it('参数非法：缺少/非法字段返回 INVALID_ARGUMENT', async () => {
    const handler = buildHandler();

    const missing = await handler({ tenantId: TENANT });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badUuid = await handler(validInput({ qualificationId: 'not-a-uuid' }));
    expect(badUuid.ok).toBe(false);
    if (!badUuid.ok) expect(badUuid.error.code).toBe('INVALID_ARGUMENT');

    const emptyKey = await handler(validInput({ idempotencyKey: '   ' }));
    expect(emptyKey.ok).toBe(false);
    if (!emptyKey.ok) expect(emptyKey.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交（幂等）：相同 idempotencyKey 返回首次结果且不重复变更', async () => {
    const handler = buildHandler();

    const first = await handler(validInput());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(validInput());
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.approvedAt).toBe(first.data.approvedAt);
  });

  it('记录不存在返回 NOT_FOUND', async () => {
    const handler = buildHandler([]);
    const res = await handler(validInput());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('NOT_FOUND');
  });

  it('非 pending 状态返回 CONFLICT_STATE', async () => {
    const handler = buildHandler([seedRecord({ status: 'approved', version: 2 })]);
    const res = await handler(validInput());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('CONFLICT_STATE');
  });
});
