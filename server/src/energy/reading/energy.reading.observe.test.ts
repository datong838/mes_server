import { describe, expect, it } from 'vitest';
import {
  EnergyReadingObserveErrorCode,
  InMemoryEnergyReadingRepo,
  createEnergyReadingObserveHandler,
  type EnergyReadingObserveDeps,
} from './energy.reading.observe.handler.js';

function makeDeps(overrides?: Partial<EnergyReadingObserveDeps>): EnergyReadingObserveDeps {
  let seq = 0;
  return {
    repo: new InMemoryEnergyReadingRepo(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `reading-${++seq}`,
    ...overrides,
  };
}

const validInput = {
  idempotencyKey: 'idem-1',
  meterId: 'meter-1',
  value: 12.5,
  observedAt: '2024-01-01T00:00:00.000Z',
  tenantId: 'tenant-1',
};

describe('energy.reading.observe handler', () => {
  it('正常路径：首次提交创建读数并返回 201', async () => {
    const handler = createEnergyReadingObserveHandler(makeDeps());
    const result = await handler.handle(validInput);

    expect(result.ok).toBe(true);
    expect(result.status).toBe(201);
    expect(result.data).toBeDefined();
    expect(result.data?.readingId).toBe('reading-1');
    expect(result.data?.tenantId).toBe('tenant-1');
    expect(result.data?.meterId).toBe('meter-1');
    expect(result.data?.value).toBe(12.5);
    expect(result.data?.unit).toBe('kWh');
    expect(result.data?.observedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.data?.replayed).toBe(false);
  });

  it('参数非法：value 为负数返回 400 INVALID_INPUT', async () => {
    const handler = createEnergyReadingObserveHandler(makeDeps());
    const result = await handler.handle({ ...validInput, value: -1 });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error?.code).toBe(EnergyReadingObserveErrorCode.INVALID_INPUT);
    expect(result.data).toBeUndefined();
  });

  it('参数非法：缺少 meterId 返回 400', async () => {
    const handler = createEnergyReadingObserveHandler(makeDeps());
    const result = await handler.handle({
      idempotencyKey: 'idem-x',
      value: 1,
      observedAt: '2024-01-01T00:00:00.000Z',
      tenantId: 'tenant-1',
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error?.code).toBe(EnergyReadingObserveErrorCode.INVALID_INPUT);
  });

  it('参数非法：非对象输入返回 400', async () => {
    const handler = createEnergyReadingObserveHandler(makeDeps());
    const result = await handler.handle(null);

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error?.code).toBe(EnergyReadingObserveErrorCode.INVALID_INPUT);
  });

  it('幂等：相同 idempotencyKey 重复提交返回首次结果且 replayed=true', async () => {
    const handler = createEnergyReadingObserveHandler(makeDeps());
    const first = await handler.handle(validInput);
    const second = await handler.handle(validInput);

    expect(first.ok).toBe(true);
    expect(first.status).toBe(201);
    expect(second.ok).toBe(true);
    expect(second.status).toBe(200);
    expect(second.data?.readingId).toBe(first.data?.readingId);
    expect(second.data?.replayed).toBe(true);
  });
});
