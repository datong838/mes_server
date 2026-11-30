import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  handler,
  reviseDraft,
  validateRequest,
  type BomDraftRecord,
  type ReviseDraftRequest,
} from './engineering.bom.reviseDraft.handler.js';

function seedDraft(): BomDraftRecord {
  return {
    draftId: 'draft-1',
    bomCode: 'BOM-001',
    version: 1,
    status: 'draft',
    lines: [
      { lineId: 'line-1', materialCode: 'MAT-A', quantity: 2, unit: 'pcs' },
      { lineId: 'line-2', materialCode: 'MAT-B', quantity: 5, unit: 'kg' },
    ],
    updatedAt: '2023-12-31T00:00:00.000Z',
  };
}

function baseRequest(): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    expectedVersion: 1,
    changes: [
      { op: 'update', lineId: 'line-1', quantity: 3 },
      { op: 'add', materialCode: 'MAT-C', quantity: 1, unit: 'pcs' },
      { op: 'remove', lineId: 'line-2' },
    ],
    idempotencyKey: 'idem-1',
  };
}

describe('engineering.bom.reviseDraft', () => {
  it('正常路径：应用变更并递增版本', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const result = await handler(baseRequest(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('revised');
    expect(result.value.version).toBe(2);
    expect(result.value.idempotencyKey).toBe('idem-1');
    expect(result.value.lines).toHaveLength(2);
    const line1 = result.value.lines.find((l) => l.lineId === 'line-1');
    expect(line1?.quantity).toBe(3);
    expect(result.value.lines.some((l) => l.lineId === 'line-2')).toBe(false);
    expect(result.value.lines.some((l) => l.materialCode === 'MAT-C')).toBe(true);
  });

  it('参数非法：缺少 draftId / changes 为空 / op 非法', async () => {
    const deps = createInMemoryDeps([seedDraft()]);

    const missingDraft = await handler(
      { draftId: '', expectedVersion: 1, changes: [{ op: 'remove', lineId: 'line-1' }] },
      deps,
    );
    expect(missingDraft.ok).toBe(false);
    if (!missingDraft.ok) expect(missingDraft.error.code).toBe('INVALID_ARGUMENT');

    const emptyChanges = await handler(
      { draftId: 'draft-1', expectedVersion: 1, changes: [] },
      deps,
    );
    expect(emptyChanges.ok).toBe(false);
    if (!emptyChanges.ok) expect(emptyChanges.error.code).toBe('INVALID_ARGUMENT');

    const badOp = await handler(
      {
        draftId: 'draft-1',
        expectedVersion: 1,
        changes: [{ op: 'rename' as unknown as 'add', materialCode: 'X', quantity: 1, unit: 'pcs' }],
      },
      deps,
    );
    expect(badOp.ok).toBe(false);
    if (!badOp.ok) expect(badOp.error.code).toBe('INVALID_ARGUMENT');

    expect(validateRequest(baseRequest())).toBeUndefined();
  });

  it('重复提交：相同 idempotencyKey 返回同一回执且不重复应用', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const first = await reviseDraft(baseRequest(), deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await reviseDraft(baseRequest(), deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.version).toBe(first.value.version);
    expect(second.value.lines).toEqual(first.value.lines);

    const stored = deps.drafts.get('draft-1');
    expect(stored?.version).toBe(2);
  });

  it('版本不一致返回 VERSION_MISMATCH', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const result = await handler({ ...baseRequest(), expectedVersion: 99 }, deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('VERSION_MISMATCH');
  });
});
