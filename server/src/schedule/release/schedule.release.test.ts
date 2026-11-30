import { describe, expect, it } from 'vitest';

import {
  ScheduleReleaseErrorCode,
  createInMemoryScheduleReleaseRepo,
  createScheduleReleaseHandler,
  type ScheduleRecord,
} from './schedule.release.handler.js';

const FIXED_NOW = new Date('2024-06-01T12:00:00.000Z');

function makeRecord(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: 'sch-1',
    tenantId: 'tenant-1',
    resourceId: 'res-1',
    status: 'scheduled',
    scheduledAt: '2024-06-02T00:00:00.000Z',
    releasedAt: null,
    releaseReason: null,
    version: 1,
    updatedAt: '2024-05-31T00:00:00.000Z',
    ...overrides,
  };
}

function makeHandler(records: ScheduleRecord[] = [makeRecord()]) {
  const repo = createInMemoryScheduleReleaseRepo({ records });
  return createScheduleReleaseHandler({
    repo,
    now: () => FIXED_NOW,
    newId: () => 'generated-id',
  });
}

describe('schedule.release handler', () => {
  it('正常路径：释放已排定记录', async () => {
    const handler = makeHandler();
    const result = await handler.handle({
      tenantId: 'tenant-1',
      scheduleId: 'sch-1',
      reason: 'resource unavailable',
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    if (!result.ok) {
      throw new Error('expected success');
    }
    const body = result.body;
    if ('code' in body) {
      throw new Error('expected response body');
    }
    expect(body.scheduleId).toBe('sch-1');
    expect(body.status).toBe('released');
    expect(body.releasedAt).toBe(FIXED_NOW.toISOString());
    expect(body.releaseReason).toBe('resource unavailable');
    expect(body.version).toBe(2);
    expect(body.idempotentReplay).toBe(false);
  });

  it('参数非法：缺少 scheduleId 返回 400', async () => {
    const handler = makeHandler();
    const result = await handler.handle({ tenantId: 'tenant-1' });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    if (result.ok) {
      throw new Error('expected failure');
    }
    const body = result.body;
    if (!('code' in body)) {
      throw new Error('expected error body');
    }
    expect(body.code).toBe(ScheduleReleaseErrorCode.INVALID_REQUEST);
  });

  it('参数非法：expectedVersion 非整数返回 400', async () => {
    const handler = makeHandler();
    const result = await handler.handle({
      tenantId: 'tenant-1',
      scheduleId: 'sch-1',
      expectedVersion: 1.5,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    if (result.ok) {
      throw new Error('expected failure');
    }
    const body = result.body;
    if (!('code' in body)) {
      throw new Error('expected error body');
    }
    expect(body.code).toBe(ScheduleReleaseErrorCode.INVALID_REQUEST);
  });

  it('重复提交：相同 idempotencyKey 返回同一结果且标记 replay', async () => {
    const handler = makeHandler();
    const payload = {
      tenantId: 'tenant-1',
      scheduleId: 'sch-1',
      reason: 'dup',
      idempotencyKey: 'idem-1',
    };

    const first = await handler.handle(payload);
    const second = await handler.handle(payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      throw new Error('expected both success');
    }
    const firstBody = first.body;
    const secondBody = second.body;
    if ('code' in firstBody || 'code' in secondBody) {
      throw new Error('expected response bodies');
    }
    expect(firstBody.idempotentReplay).toBe(false);
    expect(secondBody.idempotentReplay).toBe(true);
    expect(secondBody.version).toBe(firstBody.version);
    expect(secondBody.releasedAt).toBe(firstBody.releasedAt);
  });

  it('未找到记录返回 404', async () => {
    const handler = makeHandler();
    const result = await handler.handle({
      tenantId: 'tenant-1',
      scheduleId: 'missing',
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    if (result.ok) {
      throw new Error('expected failure');
    }
    const body = result.body;
    if (!('code' in body)) {
      throw new Error('expected error body');
    }
    expect(body.code).toBe(ScheduleReleaseErrorCode.NOT_FOUND);
  });
});
