import { describe, expect, it } from 'vitest';

import {
  EnergyUsageCorrectErrorCode,
  InMemoryEnergyUsageRepo,
  createEnergyUsageCorrectHandler,
  createEnergyUsageCorrectService,
  validateCorrectRequest,
  type CorrectEnergyUsageRequest,
  type EnergyUsageRecord,
} from './energy.usage.correct.handler.js';

const FIXED_NOW = new Date('2024-06-01T00:00:00.000Z');

function makeUsage(overrides: Partial<EnergyUsageRecord> = {}): EnergyUsageRecord {
  return {
    usageId: 'usage-1',
    siteId: 'site-1',
    meterId: 'meter-1',
    value: 100,
    unit: 'kWh',
    updatedAt: '2024-05-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRequest(
  overrides: Partial<CorrectEnergyUsageRequest> = {},
): CorrectEnergyUsageRequest {
  return {
    requestId: 'req-1',
    usageId: 'usage-1',
    correctedValue: 120,
    unit: 'kWh',
    reason: 'meter reading correction',
    operatorId: 'op-1',
    ...overrides,
  };
}

function makeDeps(usages: EnergyUsageRecord[] = [makeUsage()]) {
  const repo = new InMemoryEnergyUsageRepo({ usages });
  let seq = 0;
  return {
    repo,
    now: () => FIXED_NOW,
    newId: () => `corr-${++seq}`,
  };
}

describe('energy.usage.correct handler', () => {
  it('正常路径：修正用量并返回新值与旧值', async () => {
    const deps = makeDeps();
    const handler = createEnergyUsageCorrectHandler(deps);

    const result = await handler.handle(makeRequest());

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.data).toBeDefined();
    const data = result.data!;
    expect(data.usageId).toBe('usage-1');
    expect(data.correctedValue).toBe(120);
    expect(data.previousValue).toBe(100);
    expect(data.unit).toBe('kWh');
    expect(data.correctionId).toBe('corr-1');
    expect(data.correctedAt).toBe(FIXED_NOW.toISOString());
    expect(data.replayed).toBe(false);

    const stored = await deps.repo.findUsageById('usage-1');
    expect(stored?.value).toBe(120);
  });

  it('参数非法：缺少 usageId / 负值 / 非法单位 均返回 400', async () => {
    const handler = createEnergyUsageCorrectHandler(makeDeps());

    const missing = await handler.handle({ ...makeRequest(), usageId: '' });
    expect(missing.ok).toBe(false);
    expect(missing.status).toBe(400);
    expect(missing.error?.code).toBe(EnergyUsageCorrectErrorCode.INVALID_ARGUMENT);

    const negative = await handler.handle({ ...makeRequest(), correctedValue: -5 });
    expect(negative.ok).toBe(false);
    expect(negative.status).toBe(400);

    const badUnit = await handler.handle({ ...makeRequest(), unit: 'liter' });
    expect(badUnit.ok).toBe(false);
    expect(badUnit.status).toBe(400);

    const notObject = await handler.handle('not-an-object');
    expect(notObject.ok).toBe(false);
    expect(notObject.status).toBe(400);
  });

  it('重复提交：同一 requestId 幂等重放，不产生第二次写入', async () => {
    const deps = makeDeps();
    const service = createEnergyUsageCorrectService(deps);

    const first = await service.correct(makeRequest());
    expect(first.replayed).toBe(false);

    const second = await service.correct(makeRequest({ correctedValue: 999 }));
    expect(second.replayed).toBe(true);
    expect(second.correctionId).toBe(first.correctionId);
    expect(second.correctedValue).toBe(first.correctedValue);

    const stored = await deps.repo.findUsageById('usage-1');
    expect(stored?.value).toBe(120);
  });

  it('记录不存在返回 404；单位不一致返回 400', async () => {
    const handler = createEnergyUsageCorrectHandler(makeDeps());

    const notFound = await handler.handle(makeRequest({ usageId: 'missing' }));
    expect(notFound.ok).toBe(false);
    expect(notFound.status).toBe(404);
    expect(notFound.error?.code).toBe(EnergyUsageCorrectErrorCode.NOT_FOUND);

    const unitMismatch = await handler.handle(makeRequest({ unit: 'm3' }));
    expect(unitMismatch.ok).toBe(false);
    expect(unitMismatch.status).toBe(400);
  });

  it('validateCorrectRequest 接受合法请求并保留 occurredAt', () => {
    const req = validateCorrectRequest({
      ...makeRequest(),
      occurredAt: '2024-05-31T12:00:00.000Z',
    });
    expect(req.occurredAt).toBe('2024-05-31T12:00:00.000Z');
    expect(req.correctedValue).toBe(120);
  });
});
