import { describe, expect, it } from 'vitest';
import {
  InMemoryReviseDraftRepo,
  createReviseDraftHandler,
  type DraftRecord,
} from './dictionary.itemUomConversion.reviseDraft.handler.js';

const FIXED_NOW = new Date('2024-05-06T07:08:09.123Z');
const RECEIPT_ID = 'rcpt-0001';
const BASE_CONV = [{ fromUom: 'PCS', toUom: 'BOX', factor: 12 }];

/**
 * 2026-11-30 重写：原测试是按另一套接口写的（draftId/itemId/lines/expectedVersion、
 * 期望返回 {ok,data}、DraftRecord 带 version/lines），与本 handler 的
 * receiptId/itemCode/conversions/operator、返回 {code,message,resultKind,revision}
 * 完全对不上——运行时 5 个用例全挂，类型检查报了 44 处。
 * 现按 handler 的真实契约重写，覆盖它全部分支。
 */
function makeHandler(seed?: Partial<DraftRecord>) {
  const repo = new InMemoryReviseDraftRepo();
  const handler = createReviseDraftHandler({ repo, now: () => FIXED_NOW });
  if (seed) {
    repo.saveDraft({
      receiptId: RECEIPT_ID,
      itemCode: 'ITEM-1',
      conversions: BASE_CONV.map((c) => ({ ...c })),
      revision: 1,
      status: 'DRAFT',
      updatedBy: 'user-a',
      updatedAt: '2024-05-01T00:00:00.000Z',
      ...seed,
    });
  }
  return { repo, handler };
}

function req(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    receiptId: RECEIPT_ID,
    idempotencyKey: 'idem-1',
    itemCode: 'ITEM-1',
    operator: 'user-b',
    conversions: [{ fromUom: 'PCS', toUom: 'BOX', factor: 24 }],
    ...overrides,
  };
}

describe('dictionary.itemUomConversion.reviseDraft', () => {
  it('修订成功：revision +1、resultKind=revised、草稿被更新', () => {
    const { repo, handler } = makeHandler({});
    const res = handler(req());

    expect(res.code).toBe('OK');
    expect(res.resultKind).toBe('revised');
    expect(res.revision).toBe(2);
    expect(res.receiptId).toBe(RECEIPT_ID);

    const stored = repo.findDraft(RECEIPT_ID);
    expect(stored?.revision).toBe(2);
    expect(stored?.updatedBy).toBe('user-b');
    expect(stored?.updatedAt).toBe(FIXED_NOW.toISOString());
    expect(stored?.conversions[0]?.factor).toBe(24);
    expect(stored?.status).toBe('DRAFT');
  });

  it('内容没变：revision 不动、resultKind=unchanged', () => {
    const { repo, handler } = makeHandler({});
    const res = handler(req({ conversions: BASE_CONV.map((c) => ({ ...c })) }));

    expect(res.code).toBe('OK');
    expect(res.resultKind).toBe('unchanged');
    expect(res.revision).toBe(1);
    expect(repo.findDraft(RECEIPT_ID)?.revision).toBe(1);
  });

  it('参数非法：receiptId 为空 → INVALID_ARGUMENT', () => {
    const { handler } = makeHandler({});
    const res = handler(req({ receiptId: '   ' }));

    expect(res.code).toBe('INVALID_ARGUMENT');
    expect(res.message).toContain('receiptId');
  });

  it('参数非法：factor 非正 → INVALID_ARGUMENT', () => {
    const { handler } = makeHandler({});
    const res = handler(
      req({ conversions: [{ fromUom: 'PCS', toUom: 'BOX', factor: 0 }] }),
    );

    expect(res.code).toBe('INVALID_ARGUMENT');
    expect(res.message).toContain('factor');
  });

  it('参数非法：conversions 为空数组 → INVALID_ARGUMENT', () => {
    const { handler } = makeHandler({});
    const res = handler(req({ conversions: [] }));

    expect(res.code).toBe('INVALID_ARGUMENT');
    expect(res.message).toContain('conversions');
  });

  it('草稿不存在 → NOT_FOUND', () => {
    const { handler } = makeHandler();
    const res = handler(req());

    expect(res.code).toBe('NOT_FOUND');
    expect(res.message).toContain(RECEIPT_ID);
  });

  it('itemCode 与草稿不一致 → CONFLICT', () => {
    const { handler } = makeHandler({});
    const res = handler(req({ itemCode: 'ITEM-OTHER' }));

    expect(res.code).toBe('CONFLICT');
    expect(res.message).toContain('itemCode');
  });

  it('幂等重放：同 key 同 payload 返回首次结果，草稿不再被改', () => {
    const { repo, handler } = makeHandler({});

    const first = handler(req());
    expect(first.revision).toBe(2);
    expect(first.resultKind).toBe('revised');

    const second = handler(req());
    expect(second.code).toBe('OK');
    expect(second.revision).toBe(2);
    expect(second.resultKind).toBe('revised');
    expect(repo.findDraft(RECEIPT_ID)?.revision).toBe(2);
  });

  it('幂等冲突：同 key 不同 payload → CONFLICT', () => {
    const { handler } = makeHandler({});
    handler(req());

    const res = handler(
      req({ conversions: [{ fromUom: 'PCS', toUom: 'CTN', factor: 240 }] }),
    );

    expect(res.code).toBe('CONFLICT');
    expect(res.message).toContain('idempotencyKey');
  });
});
