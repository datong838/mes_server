import { describe, expect, it } from 'vitest';
import {
  FormulaReturnPendingHandler,
  InMemoryFormulaVersionRepo,
  InMemoryIdempotencyRepo,
  type FormulaVersionRecord,
  type ReturnPendingRequest,
} from './formula.returnPending.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function seedRecord(overrides: Partial<FormulaVersionRecord> = {}): FormulaVersionRecord {
  return {
    id: 'ver-1',
    formulaId: 'form-1',
    tenantId: 'tenant-1',
    version: 3,
    status: 'submitted',
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function makeHandler(seed: FormulaVersionRecord[] = [seedRecord()]): FormulaReturnPendingHandler {
  return new FormulaReturnPendingHandler({
    versionRepo: new InMemoryFormulaVersionRepo(seed),
    idempotencyRepo: new InMemoryIdempotencyRepo(),
    now: () => FIXED_NOW,
  });
}

function validRequest(overrides: Partial<ReturnPendingRequest> = {}): ReturnPendingRequest {
  return {
    tenantId: 'tenant-1',
    formulaId: 'form-1',
    versionId: 'ver-1',
    idempotencyKey: 'idem-1',
    operatorId: 'user-1',
    reason: 'need rework',
    ...overrides,
  };
}

describe('formula.returnPending handler', () => {
  it('正常路径：submitted 版本回退为 pending', async () => {
    const handler = makeHandler();
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('pending');
    expect(result.data.previousStatus).toBe('submitted');
    expect(result.data.versionId).toBe('ver-1');
    expect(result.data.formulaId).toBe('form-1');
    expect(result.data.updatedAt).toBe(FIXED_NOW.toISOString());
    expect(result.data.idempotentReplay).toBe(false);
  });

  it('参数非法：缺少必填字段返回 INVALID_ARGUMENT', async () => {
    const handler = makeHandler();
    const result = await handler.handle({ tenantId: 'tenant-1' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details?.field).toBeDefined();
  });

  it('参数非法：非对象入参返回 INVALID_ARGUMENT', async () => {
    const handler = makeHandler();
    const result = await handler.handle(null);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同幂等键返回首次结果且标记 replay', async () => {
    const handler = makeHandler();
    const first = await handler.handle(validRequest());
    const second = await handler.handle(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.status).toBe(first.data.status);
    expect(second.data.updatedAt).toBe(first.data.updatedAt);
  });

  it('状态非法：draft 版本不允许回退 pending', async () => {
    const handler = makeHandler([seedRecord({ status: 'draft' })]);
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_STATE_TRANSITION');
  });

  it('不存在：未知 versionId 返回 NOT_FOUND', async () => {
    const handler = makeHandler();
    const result = await handler.handle(validRequest({ versionId: 'ver-missing' }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });
});
