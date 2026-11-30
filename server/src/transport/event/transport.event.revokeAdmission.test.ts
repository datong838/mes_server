import { describe, expect, it } from 'vitest';
import {
  InMemoryTransportEventRepo,
  isHandlerError,
  revokeAdmissionHandler,
  type HandlerDeps,
  type TransportEventRecord,
} from './transport.event.revokeAdmission.handler.js';

function seedRecord(overrides: Partial<TransportEventRecord> = {}): TransportEventRecord {
  return {
    eventId: 'evt-1',
    admissionStatus: 'ADMITTED',
    revokedAt: null,
    reason: null,
    operatorId: null,
    idempotencyKey: null,
    ...overrides,
  };
}

function makeDeps(seed: TransportEventRecord[] = [seedRecord()]): HandlerDeps {
  return {
    repo: new InMemoryTransportEventRepo(seed),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

describe('transport.event.revokeAdmission', () => {
  it('正常路径：撤销准入成功', async () => {
    const deps = makeDeps();
    const res = await revokeAdmissionHandler(
      { eventId: 'evt-1', reason: 'compliance hold', operatorId: 'op-1' },
      deps,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.eventId).toBe('evt-1');
      expect(res.data.admissionStatus).toBe('REVOKED');
      expect(res.data.revokedAt).toBe('2024-01-01T00:00:00.000Z');
      expect(res.data.reason).toBe('compliance hold');
      expect(res.data.operatorId).toBe('op-1');
    }
    const stored = await deps.repo.findById('evt-1');
    expect(stored?.admissionStatus).toBe('REVOKED');
  });

  it('参数非法：缺少 eventId 返回 INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const res = await revokeAdmissionHandler({ reason: 'x', operatorId: 'op-1' }, deps);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('INVALID_ARGUMENT');
      expect(res.error.details?.field).toBe('eventId');
    }
  });

  it('参数非法：非对象入参返回 INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const res = await revokeAdmissionHandler(null, deps);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('重复提交（幂等）：相同 idempotencyKey 返回同一结果', async () => {
    const deps = makeDeps();
    const body = {
      eventId: 'evt-1',
      reason: 'compliance hold',
      operatorId: 'op-1',
      idempotencyKey: 'idem-1',
    };
    const first = await revokeAdmissionHandler(body, deps);
    const second = await revokeAdmissionHandler(body, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
    }
  });

  it('重复提交（幂等）：不同 key 重复撤销返回 ALREADY_REVOKED', async () => {
    const deps = makeDeps();
    const first = await revokeAdmissionHandler(
      { eventId: 'evt-1', reason: 'r1', operatorId: 'op-1', idempotencyKey: 'idem-a' },
      deps,
    );
    expect(first.ok).toBe(true);
    const second = await revokeAdmissionHandler(
      { eventId: 'evt-1', reason: 'r2', operatorId: 'op-1', idempotencyKey: 'idem-b' },
      deps,
    );
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('ALREADY_REVOKED');
    }
  });

  it('事件不存在返回 EVENT_NOT_FOUND', async () => {
    const deps = makeDeps();
    const res = await revokeAdmissionHandler(
      { eventId: 'evt-missing', reason: 'r', operatorId: 'op-1' },
      deps,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('EVENT_NOT_FOUND');
    }
  });

  it('isHandlerError 泛型守卫可正确收窄', () => {
    const res = { ok: false as const, error: { code: 'INVALID_ARGUMENT' as const, message: 'bad' } };
    if (isHandlerError(res.error)) {
      expect(res.error.code).toBe('INVALID_ARGUMENT');
    } else {
      throw new Error('expected handler error');
    }
  });
});
