import { describe, expect, it } from 'vitest';

import {
  confirmCharge,
  handler,
  isEnergyError,
  type ChargeConfirmRepo,
  type ChargeConfirmResponse,
  type ChargeSessionRecord,
  type ChargeSessionRepo,
  type ConfirmDeps,
} from './energy.charge.confirm.handler.js';

interface Harness {
  deps: ConfirmDeps;
  sessions: Map<string, ChargeSessionRecord>;
  confirms: Map<string, ChargeConfirmResponse>;
}

function makeSession(overrides: Partial<ChargeSessionRecord> = {}): ChargeSessionRecord {
  return {
    sessionId: 'sess-001',
    tenantId: 'tenant-a',
    userId: 'user-1',
    stationId: 'station-1',
    connectorId: 'conn-1',
    energyKwh: 12.3456,
    unitPrice: 1.2,
    amount: 14.81472,
    status: 'PENDING',
    startedAt: '2024-05-01T10:00:00.000Z',
    endedAt: '2024-05-01T11:00:00.000Z',
    confirmedAt: null,
    ...overrides,
  };
}

function createHarness(seed: ChargeSessionRecord[] = [makeSession()]): Harness {
  const sessions = new Map<string, ChargeSessionRecord>();
  for (const s of seed) {
    sessions.set(`${s.tenantId}:${s.sessionId}`, s);
  }
  const confirms = new Map<string, ChargeConfirmResponse>();

  const sessionRepo: ChargeSessionRepo = {
    async findById(tenantId, sessionId) {
      return sessions.get(`${tenantId}:${sessionId}`) ?? null;
    },
    async markConfirmed(tenantId, sessionId, confirmedAt) {
      const key = `${tenantId}:${sessionId}`;
      const current = sessions.get(key);
      if (current === undefined) {
        return null;
      }
      if (current.status !== 'PENDING') {
        return null;
      }
      const updated: ChargeSessionRecord = {
        ...current,
        status: 'CONFIRMED',
        confirmedAt,
      };
      sessions.set(key, updated);
      return updated;
    },
  };

  const confirmRepo: ChargeConfirmRepo = {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      return confirms.get(`${tenantId}:${idempotencyKey}`) ?? null;
    },
    async save(tenantId, idempotencyKey, response) {
      confirms.set(`${tenantId}:${idempotencyKey}`, response);
    },
  };

  let seq = 0;
  const deps: ConfirmDeps = {
    sessionRepo,
    confirmRepo,
    now: () => new Date('2024-05-01T12:00:00.000Z'),
    newId: () => {
      seq += 1;
      return `audit-${seq}`;
    },
  };

  return { deps, sessions, confirms };
}

const validRequest = {
  tenantId: 'tenant-a',
  sessionId: 'sess-001',
  idempotencyKey: 'idem-001',
  operatorId: 'op-1',
  remark: 'manual confirm',
};

describe('energy.charge.confirm', () => {
  it('正常路径：确认 PENDING 会话并返回结算摘要', async () => {
    const h = createHarness();
    const result = await confirmCharge(h.deps, validRequest);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.sessionId).toBe('sess-001');
    expect(result.data.status).toBe('CONFIRMED');
    expect(result.data.amount).toBe(14.81);
    expect(result.data.energyKwh).toBe(12.35);
    expect(result.data.confirmedAt).toBe('2024-05-01T12:00:00.000Z');
    expect(result.data.replayed).toBe(false);

    const stored = h.sessions.get('tenant-a:sess-001');
    expect(stored?.status).toBe('CONFIRMED');
    expect(h.confirms.has('tenant-a:idem-001')).toBe(true);
  });

  it('参数非法：缺少 sessionId 返回 INVALID_ARGUMENT 且 handler 映射 400', async () => {
    const h = createHarness();
    const bad = { tenantId: 'tenant-a', idempotencyKey: 'idem-x', operatorId: 'op-1' };

    const result = await confirmCharge(h.deps, bad);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(isEnergyError(result.error)).toBe(true);
    expect(result.error.code).toBe('INVALID_ARGUMENT');

    const res = await handler(h.deps, bad);
    expect(res.status).toBe(400);
    expect(res.body['ok']).toBe(false);
  });

  it('重复提交：同一 idempotencyKey 返回首次结果且 replayed=true', async () => {
    const h = createHarness();
    const first = await confirmCharge(h.deps, validRequest);
    expect(first.ok).toBe(true);

    const second = await confirmCharge(h.deps, validRequest);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(second.data.replayed).toBe(true);
    expect(second.data.confirmedAt).toBe(first.data.confirmedAt);
    expect(second.data.amount).toBe(first.data.amount);
    expect(h.confirms.size).toBe(1);
  });

  it('会话不存在返回 SESSION_NOT_FOUND（404）', async () => {
    const h = createHarness([]);
    const res = await handler(h.deps, validRequest);
    expect(res.status).toBe(404);
    const body = res.body['error'];
    expect(body).toBeDefined();
    if (typeof body === 'object' && body !== null) {
      expect((body as { code?: unknown }).code).toBe('SESSION_NOT_FOUND');
    }
  });

  it('幂等键被不同会话复用返回 IDEMPOTENCY_CONFLICT（409）', async () => {
    const h = createHarness([
      makeSession(),
      makeSession({ sessionId: 'sess-002' }),
    ]);
    const first = await confirmCharge(h.deps, validRequest);
    expect(first.ok).toBe(true);

    const res = await handler(h.deps, { ...validRequest, sessionId: 'sess-002' });
    expect(res.status).toBe(409);
    const body = res.body['error'];
    if (typeof body === 'object' && body !== null) {
      expect((body as { code?: unknown }).code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
