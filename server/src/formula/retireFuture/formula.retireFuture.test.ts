import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  retireFuture,
  type FormulaRecord,
  type RetireFutureRequest,
} from './formula.retireFuture.handler.js';

const FIXED_NOW = new Date('2025-01-01T00:00:00.000Z');

function seedRecord(): FormulaRecord {
  return {
    formulaId: 'f-1',
    tenantId: 't-1',
    name: 'demo formula',
    version: 1,
    status: 'active',
    effectiveFrom: '2024-01-01T00:00:00.000Z',
    retiredAt: null,
    updatedAt: '2024-06-01T00:00:00.000Z',
  };
}

function baseRequest(): RetireFutureRequest {
  return {
    tenantId: 't-1',
    formulaId: 'f-1',
    retireAt: '2025-06-01T00:00:00.000Z',
    reason: 'superseded by v2',
    idempotencyKey: 'idem-1',
  };
}

describe('formula.retireFuture', () => {
  it('正常路径：未来时间退役成功', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    deps.now = () => FIXED_NOW;
    const res = await retireFuture(deps, baseRequest());
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.formulaId).toBe('f-1');
      expect(res.value.status).toBe('retired');
      expect(res.value.retireAt).toBe('2025-06-01T00:00:00.000Z');
      expect(res.value.scheduled).toBe(true);
    }
  });

  it('参数非法：缺少 tenantId / retireAt 非未来时间', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    deps.now = () => FIXED_NOW;

    const missing = await retireFuture(deps, {
      ...baseRequest(),
      tenantId: '',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const past = await retireFuture(deps, {
      ...baseRequest(),
      retireAt: '2024-01-01T00:00:00.000Z',
      idempotencyKey: 'idem-2',
    });
    expect(past.ok).toBe(false);
    if (!past.ok) {
      expect(past.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('重复提交：同一幂等键返回相同结果且不重复写', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    deps.now = () => FIXED_NOW;
    let saveCount = 0;
    const originalSave = deps.repo.save.bind(deps.repo);
    deps.repo.save = async (record: FormulaRecord): Promise<void> => {
      saveCount += 1;
      await originalSave(record);
    };

    const first = await retireFuture(deps, baseRequest());
    const second = await retireFuture(deps, baseRequest());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toEqual(first.value);
    }
    expect(saveCount).toBe(1);
  });

  it('未找到公式返回 NOT_FOUND', async () => {
    const deps = createInMemoryDeps([]);
    deps.now = () => FIXED_NOW;
    const res = await retireFuture(deps, baseRequest());
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('NOT_FOUND');
    }
  });
});
