import { describe, expect, it } from 'vitest';
import {
  InMemoryPriceTaxDraftRepo,
  createPriceTaxDraft,
  isRuleError,
  validateRequest,
  type CreatePriceTaxDraftRequest,
  type HandlerDeps,
} from './rule.priceTax.createDraft.handler.js';

function makeDeps(): HandlerDeps {
  let seq = 0;
  return {
    repo: new InMemoryPriceTaxDraftRepo(),
    newId: () => `draft-${++seq}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

function validRequest(): CreatePriceTaxDraftRequest {
  return {
    taxCode: 'VAT-CN-13',
    taxName: '增值税13%',
    taxRate: 13,
    countryCode: 'CN',
    effectiveDate: '2024-01-01',
    remark: '标准税率',
    idempotencyKey: 'idem-001',
  };
}

describe('rule.priceTax.createDraft', () => {
  it('正常路径：创建草稿成功', async () => {
    const deps = makeDeps();
    const result = await createPriceTaxDraft(validRequest(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.replayed).toBe(false);
    expect(result.value.draft.id).toBe('draft-1');
    expect(result.value.draft.taxCode).toBe('VAT-CN-13');
    expect(result.value.draft.taxRate).toBe(13);
    expect(result.value.draft.status).toBe('DRAFT');
    expect(result.value.draft.countryCode).toBe('CN');
    expect(result.value.draft.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('参数非法：税率越界与缺失字段被拒绝', async () => {
    const deps = makeDeps();
    const badRate = await createPriceTaxDraft({ ...validRequest(), taxRate: 150 }, deps);
    expect(badRate.ok).toBe(false);
    if (badRate.ok) return;
    expect(badRate.error.code).toBe('INVALID_ARGUMENT');

    const missing = await createPriceTaxDraft({ taxName: 'x' }, deps);
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await createPriceTaxDraft(null, deps);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同幂等键返回同一草稿且 replayed=true', async () => {
    const deps = makeDeps();
    const first = await createPriceTaxDraft(validRequest(), deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await createPriceTaxDraft(validRequest(), deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.replayed).toBe(true);
    expect(second.value.draft.id).toBe(first.value.draft.id);
  });

  it('taxCode 冲突但幂等键不同：返回 DUPLICATE_TAX_CODE', async () => {
    const deps = makeDeps();
    const first = await createPriceTaxDraft(validRequest(), deps);
    expect(first.ok).toBe(true);

    const conflict = await createPriceTaxDraft(
      { ...validRequest(), idempotencyKey: 'idem-002' },
      deps,
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('DUPLICATE_TAX_CODE');
  });

  it('validateRequest 与 isRuleError 类型守卫可用', () => {
    const ok = validateRequest(validRequest());
    expect(ok.ok).toBe(true);

    const bad = validateRequest({ taxCode: 'bad code!', taxName: 'x', taxRate: 1, idempotencyKey: 'k' });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(isRuleError(bad.error)).toBe(true);
    expect(isRuleError({ foo: 1 })).toBe(false);
  });
});
