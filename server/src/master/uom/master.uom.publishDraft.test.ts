import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createPublishDraftHandler,
  type HandlerDeps,
  type UomDraftRecord,
} from './master.uom.publishDraft.handler.js';

const FIXED_NOW = new Date('2024-05-06T07:08:09.123Z');
const DRAFT_ID = 'uom-1';

/**
 * 2026-11-30 重写：原测试 import 的是 handler / publishDraft /
 * validatePublishDraftRequest / UomPublishDraftError，实现里没有这些符号
 * （只有 createPublishDraftHandler / createInMemoryDeps），类型 7 处报错。
 * 现按真实契约重写。
 */
function seedUom(overrides: Partial<UomDraftRecord> = {}): UomDraftRecord {
  return {
    id: DRAFT_ID,
    code: 'KG',
    name: '千克',
    status: 'draft',
    version: 1,
    createdAt: '2024-05-01T00:00:00.000Z',
    updatedAt: '2024-05-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeHandler(seed: UomDraftRecord[] = [seedUom()]) {
  const deps: HandlerDeps = createInMemoryDeps(seed);
  let seq = 0;
  deps.clock = { now: () => FIXED_NOW };
  deps.idGenerator = { next: () => `rcpt_${(seq += 1)}` };
  return { handler: createPublishDraftHandler(deps), deps };
}

function req(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { idempotencyKey: 'idem-1', draftId: DRAFT_ID, ...overrides };
}

describe('master.uom.publishDraft', () => {
  it('发布成功：status=published、version +1、resultKind=published', async () => {
    const { handler, deps } = makeHandler();
    const res = await handler(req());

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.resultKind).toBe('published');
    expect(res.value.draftId).toBe(DRAFT_ID);
    expect(res.value.version).toBe(2);
    expect(res.value.publishedAt).toBe(FIXED_NOW.toISOString());

    const stored = await deps.uomRepo.findById(DRAFT_ID);
    expect(stored?.status).toBe('published');
    expect(stored?.version).toBe(2);
  });

  it('幂等重放：同 key 再发 → resultKind=replayed，版本不再 +1', async () => {
    const { handler, deps } = makeHandler();

    const first = await handler(req());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(req());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.resultKind).toBe('replayed');
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect((await deps.uomRepo.findById(DRAFT_ID))?.version).toBe(2);
  });

  it('参数非法：缺 draftId → VALIDATION_ERROR', async () => {
    const { handler } = makeHandler();
    const res = await handler({ idempotencyKey: 'idem-1' });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('VALIDATION_ERROR');
  });

  it('草稿不存在 → DRAFT_NOT_FOUND', async () => {
    const { handler } = makeHandler([]);
    const res = await handler(req());

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('DRAFT_NOT_FOUND');
  });

  it('已发布 → ALREADY_PUBLISHED', async () => {
    const { handler } = makeHandler([seedUom({ status: 'published' })]);
    const res = await handler(req({ idempotencyKey: 'idem-other' }));

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('ALREADY_PUBLISHED');
  });

  it('已归档 → VALIDATION_ERROR（不可发布）', async () => {
    const { handler } = makeHandler([seedUom({ status: 'archived' })]);
    const res = await handler(req({ idempotencyKey: 'idem-other' }));

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('VALIDATION_ERROR');
  });

  it('乐观锁：expectedVersion 不符 → VERSION_CONFLICT', async () => {
    const { handler } = makeHandler([seedUom({ version: 3 })]);
    const res = await handler(req({ expectedVersion: 1 }));

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('VERSION_CONFLICT');
    expect(res.error.details).toMatchObject({ expectedVersion: 1, actualVersion: 3 });
  });
});
