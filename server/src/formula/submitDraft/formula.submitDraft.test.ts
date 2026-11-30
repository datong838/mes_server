import { describe, expect, it } from 'vitest';

import {
  FormulaSubmitDraftErrorCode,
  FormulaSubmitDraftHandler,
  FormulaSubmitDraftService,
  InMemoryFormulaDraftRepo,
  createFormulaSubmitDraftHandler,
} from './formula.submitDraft.handler.js';

function makeHandler(): FormulaSubmitDraftHandler {
  const repo = new InMemoryFormulaDraftRepo([
    { formulaId: 'F-001', currentDraftVersion: 0 },
    { formulaId: 'F-002', currentDraftVersion: 3 },
  ]);
  const service = new FormulaSubmitDraftService({
    repo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  });
  return new FormulaSubmitDraftHandler({ service });
}

const validRequest = {
  formulaId: 'F-001',
  expression: 'a + b * 2',
  draftVersion: 1,
  idempotencyKey: 'idem-001',
  operatorId: 'user-42',
  remark: '首次草稿',
};

describe('formula.submitDraft handler', () => {
  it('正常路径：提交草稿成功', async () => {
    const handler = makeHandler();
    const result = await handler.handle(validRequest);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.formulaId).toBe('F-001');
    expect(result.data.draftVersion).toBe(1);
    expect(result.data.status).toBe('DRAFT');
    expect(result.data.replayed).toBe(false);
    expect(result.data.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.data.submittedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('参数非法：缺少 expression 返回 INVALID_ARGUMENT', async () => {
    const handler = makeHandler();
    const result = await handler.handle({
      formulaId: 'F-001',
      draftVersion: 1,
      idempotencyKey: 'idem-002',
      operatorId: 'user-42',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe(FormulaSubmitDraftErrorCode.INVALID_ARGUMENT);
    expect(result.details).toEqual({ field: 'expression' });
  });

  it('参数非法：draftVersion 非正整数', async () => {
    const handler = makeHandler();
    const result = await handler.handle({ ...validRequest, draftVersion: 0 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe(FormulaSubmitDraftErrorCode.INVALID_ARGUMENT);
    expect(result.details).toEqual({ field: 'draftVersion' });
  });

  it('重复提交：同一 idempotencyKey 幂等返回首次结果', async () => {
    const handler = makeHandler();
    const first = await handler.handle(validRequest);
    const second = await handler.handle(validRequest);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.data.replayed).toBe(true);
    expect(second.data.draftId).toBe(first.data.draftId);
    expect(second.data.contentHash).toBe(first.data.contentHash);
    expect(second.data.submittedAt).toBe(first.data.submittedAt);
  });

  it('版本冲突：draftVersion 与当前版本不匹配返回 DRAFT_CONFLICT', async () => {
    const handler = makeHandler();
    const result = await handler.handle({
      ...validRequest,
      formulaId: 'F-002',
      draftVersion: 1,
      idempotencyKey: 'idem-003',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe(FormulaSubmitDraftErrorCode.DRAFT_CONFLICT);
    expect(result.details).toEqual({
      formulaId: 'F-002',
      expectedDraftVersion: 4,
      actualDraftVersion: 1,
    });
  });

  it('公式不存在：返回 FORMULA_NOT_FOUND', async () => {
    const handler = makeHandler();
    const result = await handler.handle({
      ...validRequest,
      formulaId: 'F-404',
      idempotencyKey: 'idem-004',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe(FormulaSubmitDraftErrorCode.FORMULA_NOT_FOUND);
  });

  it('工厂函数可创建默认 handler 并完成提交', async () => {
    // 【2026-11-29 00:5x A1′ 行为验证抓出的测试缺陷】原用例用空 repo 调工厂，
    // 却期望 formulaId='F-NEW' 提交成功——空 repo 里没有该公式，服务必然返回
    // FORMULA_NOT_FOUND（这是正确领域行为）。测试前提错误，非实现缺陷。
    // 修正：注入预置 F-NEW 的 repo（与其余用例同口径）。
    const handler = createFormulaSubmitDraftHandler(
      new InMemoryFormulaDraftRepo([{ formulaId: 'F-NEW', currentDraftVersion: 0 }]),
    );
    const result = await handler.handle({
      formulaId: 'F-NEW',
      expression: 'x * y',
      draftVersion: 1,
      idempotencyKey: 'idem-new',
      operatorId: 'user-7',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.formulaId).toBe('F-NEW');
    expect(result.data.replayed).toBe(false);
  });
});
