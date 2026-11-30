import { describe, expect, it } from 'vitest';

import {
  ChangeFutureCommercialErrorCode,
  createChangeFutureCommercialHandler,
  createInMemoryCommercialTermRepo,
  isChangeFutureCommercialError,
  validateRequest,
  type ChangeFutureCommercialRequest,
  type CommercialTerm,
} from './subcontract.changeFutureCommercial.handler.js';

const FIXED_NOW = new Date('2025-01-15T08:00:00.000Z');

function seedTerm(overrides: Partial<CommercialTerm> = {}): CommercialTerm {
  return {
    termId: 'term-001',
    subcontractId: 'sub-001',
    effectiveFrom: '2025-01-01',
    currency: 'CNY',
    unitPrice: 100,
    quantity: 10,
    paymentTerms: 'NET30',
    status: 'EFFECTIVE',
    version: 1,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function validRequest(overrides: Partial<ChangeFutureCommercialRequest> = {}): ChangeFutureCommercialRequest {
  return {
    subcontractId: 'sub-001',
    effectiveFrom: '2025-03-01',
    currency: 'USD',
    unitPrice: 120,
    quantity: 20,
    paymentTerms: 'NET45',
    idempotencyKey: 'idem-001',
    expectedVersion: 1,
    ...overrides,
  };
}

function buildHandler(seed: readonly CommercialTerm[] = [seedTerm()]) {
  const repo = createInMemoryCommercialTermRepo(seed);
  let counter = 0;
  const handler = createChangeFutureCommercialHandler({
    repo,
    now: () => FIXED_NOW,
    newId: () => `term-new-${++counter}`,
  });
  return { repo, handler };
}

describe('subcontract.changeFutureCommercial', () => {
  it('正常路径：生成新条款并把旧条款置为 SUPERSEDED', async () => {
    const { repo, handler } = buildHandler();

    const result = await handler.handle(validRequest());

    expect(isChangeFutureCommercialError(result)).toBe(false);
    if (isChangeFutureCommercialError(result)) {
      throw new Error(`unexpected error: ${result.code}`);
    }
    expect(result.idempotentReplay).toBe(false);
    expect(result.previousTermId).toBe('term-001');
    expect(result.term.status).toBe('EFFECTIVE');
    expect(result.term.version).toBe(2);
    expect(result.term.currency).toBe('USD');
    expect(result.term.unitPrice).toBe(120);
    expect(result.term.createdAt).toBe(FIXED_NOW.toISOString());

    const oldTerm = await repo.findById('term-001');
    expect(oldTerm?.status).toBe('SUPERSEDED');
  });

  it('参数非法：缺少必填字段与非法数值返回 INVALID_ARGUMENT', async () => {
    const { handler } = buildHandler();

    const missing = await handler.handle(validRequest({ subcontractId: '' }));
    expect(isChangeFutureCommercialError(missing)).toBe(true);
    if (isChangeFutureCommercialError(missing)) {
      expect(missing.code).toBe(ChangeFutureCommercialErrorCode.INVALID_ARGUMENT);
    }

    const badDate = await handler.handle(validRequest({ effectiveFrom: '2025/03/01' }));
    expect(isChangeFutureCommercialError(badDate)).toBe(true);
    if (isChangeFutureCommercialError(badDate)) {
      expect(badDate.code).toBe(ChangeFutureCommercialErrorCode.INVALID_ARGUMENT);
    }

    const badPrice = await handler.handle(validRequest({ unitPrice: -1 }));
    expect(isChangeFutureCommercialError(badPrice)).toBe(true);
    if (isChangeFutureCommercialError(badPrice)) {
      expect(badPrice.code).toBe(ChangeFutureCommercialErrorCode.INVALID_ARGUMENT);
    }

    const badCurrency = await handler.handle(validRequest({ currency: 'usd' }));
    expect(isChangeFutureCommercialError(badCurrency)).toBe(true);

    const direct = validateRequest(validRequest({ quantity: 0 }));
    expect(direct?.code).toBe(ChangeFutureCommercialErrorCode.INVALID_ARGUMENT);
  });

  it('重复提交：同一 idempotencyKey 返回首次结果且不重复落库', async () => {
    const { repo, handler } = buildHandler();
    const request = validRequest({ idempotencyKey: 'idem-dup' });

    const first = await handler.handle(request);
    expect(isChangeFutureCommercialError(first)).toBe(false);
    if (isChangeFutureCommercialError(first)) {
      throw new Error(`unexpected error: ${first.code}`);
    }

    const second = await handler.handle(request);
    expect(isChangeFutureCommercialError(second)).toBe(false);
    if (isChangeFutureCommercialError(second)) {
      throw new Error(`unexpected error: ${second.code}`);
    }

    expect(second.idempotentReplay).toBe(true);
    expect(second.term.termId).toBe(first.term.termId);
    expect(repo.terms.size).toBe(2); // 旧条款 + 新条款，未重复插入
  });

  it('并发冲突：expectedVersion 不匹配返回 CONFLICT', async () => {
    const { handler } = buildHandler();

    const result = await handler.handle(validRequest({ expectedVersion: 99 }));
    expect(isChangeFutureCommercialError(result)).toBe(true);
    if (isChangeFutureCommercialError(result)) {
      expect(result.code).toBe(ChangeFutureCommercialErrorCode.CONFLICT);
    }
  });

  it('未找到：分包无生效条款返回 NOT_FOUND', async () => {
    const { handler } = buildHandler([]);

    const result = await handler.handle(validRequest());
    expect(isChangeFutureCommercialError(result)).toBe(true);
    if (isChangeFutureCommercialError(result)) {
      expect(result.code).toBe(ChangeFutureCommercialErrorCode.NOT_FOUND);
    }
  });
});
