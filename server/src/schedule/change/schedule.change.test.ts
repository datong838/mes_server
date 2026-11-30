import { describe, it, expect } from 'vitest';
import {
  handleScheduleChange,
  createInMemoryScheduleChangeRepo,
  validateScheduleChangeRequest,
  type ScheduleRecord,
  type ScheduleChangeDeps,
} from './schedule.change.handler.js';

function seedRecord(): ScheduleRecord {
  return {
    scheduleId: 'sch-1',
    tenantId: 'tenant-1',
    startAt: '2025-01-01T00:00:00.000Z',
    endAt: '2025-01-01T08:00:00.000Z',
    version: 1,
    updatedAt: '2025-01-01T00:00:00.000Z',
  };
}

function makeDeps(): ScheduleChangeDeps {
  return {
    repo: createInMemoryScheduleChangeRepo([seedRecord()]),
    newId: () => 'audit-1',
    now: () => new Date('2025-02-01T00:00:00.000Z'),
  };
}

describe('schedule.change handler', () => {
  it('正常路径：变更成功并返回新版本', async () => {
    const deps = makeDeps();
    const result = await handleScheduleChange(deps, {
      scheduleId: 'sch-1',
      tenantId: 'tenant-1',
      newStartAt: '2025-01-02T00:00:00.000Z',
      newEndAt: '2025-01-02T08:00:00.000Z',
      reason: 'shift swap',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.scheduleId).toBe('sch-1');
      expect(result.data.startAt).toBe('2025-01-02T00:00:00.000Z');
      expect(result.data.endAt).toBe('2025-01-02T08:00:00.000Z');
      expect(result.data.version).toBe(2);
      expect(result.data.changedAt).toBe('2025-02-01T00:00:00.000Z');
    }
  });

  it('参数非法：缺少 scheduleId 返回 INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const result = await handleScheduleChange(deps, {
      tenantId: 'tenant-1',
      newStartAt: '2025-01-02T00:00:00.000Z',
      newEndAt: '2025-01-02T08:00:00.000Z',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('参数非法：结束时间早于开始时间', () => {
    const parsed = validateScheduleChangeRequest({
      scheduleId: 'sch-1',
      tenantId: 'tenant-1',
      newStartAt: '2025-01-02T08:00:00.000Z',
      newEndAt: '2025-01-02T00:00:00.000Z',
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('重复提交：相同 requestId 幂等返回首次结果', async () => {
    const deps = makeDeps();
    const payload = {
      scheduleId: 'sch-1',
      tenantId: 'tenant-1',
      newStartAt: '2025-01-02T00:00:00.000Z',
      newEndAt: '2025-01-02T08:00:00.000Z',
      requestId: 'req-1',
    };
    const first = await handleScheduleChange(deps, payload);
    expect(first.ok).toBe(true);
    const second = await handleScheduleChange(deps, payload);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.version).toBe(first.data.version);
      expect(second.data.changedAt).toBe(first.data.changedAt);
    }
  });

  it('不存在：返回 NOT_FOUND', async () => {
    const deps = makeDeps();
    const result = await handleScheduleChange(deps, {
      scheduleId: 'sch-missing',
      tenantId: 'tenant-1',
      newStartAt: '2025-01-02T00:00:00.000Z',
      newEndAt: '2025-01-02T08:00:00.000Z',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });
});
