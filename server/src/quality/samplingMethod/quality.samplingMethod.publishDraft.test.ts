import { describe, expect, it } from 'vitest';
import {
  InMemorySamplingMethodRepo,
  createPublishDraftHandler,
  validateRequest,
  type SamplingMethodDraftRecord,
} from './quality.samplingMethod.publishDraft.handler.js';

const FIXED_NOW = new Date('2024-05-01T08:00:00.000Z');

function seedDraft(overrides: Partial<SamplingMethodDraftRecord> = {}): SamplingMethodDraftRecord {
  return {
    draftId: 'sm_draft_001',
    status: 'draft',
    version: 0,
    name: 'AQL 抽样方法',
    updatedAt: '2024-04-30T00:00:00.000Z',
    ...overrides,
  };
}

function makeHandler(seed: SamplingMethodDraftRecord[] = [seedDraft()]) {
  const repo = new InMemorySamplingMethodRepo(seed);
  const handler = createPublishDraftHandler(repo, () => FIXED_NOW);
  return { repo, handler };
}

const validReq = {
  draftId: 'sm_draft_001',
  idempotencyKey: 'idem-key-0001',
  operatorId: 'user_42',
  remark: '首次发布',
};

describe('quality.samplingMethod.publishDraft', () => {
  it('正常路径：发布草稿返回 published 回执并推进版本', async () => {
    const { repo, handler } = makeHandler();
    const res = await handler(validReq);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('published');
    expect(res.data.draftId).toBe('sm_draft_001');
    expect(res.data.idempotencyKey).toBe('idem-key-0001');
    expect(res.data.version).toBe(1);
    expect(res.data.publishedAt).toBe(FIXED_NOW.toISOString());
    expect(res.data.receiptId).toMatch(/^rcpt_[0-9a-f]{24}$/);

    const draft = await repo.findDraft('sm_draft_001');
    expect(draft?.status).toBe('published');
    expect(draft?.version).toBe(1);
  });

  it('参数非法：缺少 draftId / idempotencyKey 过短 / 非对象入参均返回 INVALID_ARGUMENT', async () => {
    const { handler } = makeHandler();

    const missingDraft = await handler({ idempotencyKey: 'idem-key-0001', operatorId: 'user_42' });
    expect(missingDraft.ok).toBe(false);
    if (!missingDraft.ok) {
      expect(missingDraft.error.code).toBe('INVALID_ARGUMENT');
      expect(missingDraft.error.details?.field).toBe('draftId');
    }

    const shortKey = await handler({ ...validReq, idempotencyKey: 'short' });
    expect(shortKey.ok).toBe(false);
    if (!shortKey.ok) {
      expect(shortKey.error.code).toBe('INVALID_ARGUMENT');
      expect(shortKey.error.details?.field).toBe('idempotencyKey');
    }

    const notObject = await handler('not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const badRemark = await handler({ ...validReq, remark: 123 });
    expect(badRemark.ok).toBe(false);
    if (!badRemark.ok) {
      expect(badRemark.error.details?.field).toBe('remark');
    }
  });

  it('重复提交：同一 idempotencyKey 返回 already_published 且版本不变', async () => {
    const { repo, handler } = makeHandler();

    const first = await handler(validReq);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(validReq);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.resultKind).toBe('already_published');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.publishedAt).toBe(first.data.publishedAt);

    const draft = await repo.findDraft('sm_draft_001');
    expect(draft?.version).toBe(1);
  });

  it('幂等键冲突：同一 key 用于不同草稿返回 IDEMPOTENCY_CONFLICT', async () => {
    const { handler } = makeHandler([
      seedDraft(),
      seedDraft({ draftId: 'sm_draft_002', name: '另一抽样方法' }),
    ]);

    const first = await handler(validReq);
    expect(first.ok).toBe(true);

    const conflict = await handler({ ...validReq, draftId: 'sm_draft_002' });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(conflict.error.details?.boundDraftId).toBe('sm_draft_001');
    }
  });

  it('草稿不存在或已归档时返回对应错误码', async () => {
    const { handler } = makeHandler([seedDraft({ draftId: 'sm_draft_arch', status: 'archived' })]);

    const notFound = await handler({ ...validReq, draftId: 'sm_missing' });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('DRAFT_NOT_FOUND');
    }

    const archived = await handler({ ...validReq, draftId: 'sm_draft_arch' });
    expect(archived.ok).toBe(false);
    if (!archived.ok) {
      expect(archived.error.code).toBe('DRAFT_NOT_PUBLISHABLE');
    }
  });

  it('validateRequest 对合法入参返回规范化请求对象', () => {
    const res = validateRequest(validReq);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toEqual({
      draftId: 'sm_draft_001',
      idempotencyKey: 'idem-key-0001',
      operatorId: 'user_42',
      remark: '首次发布',
    });
  });
});
