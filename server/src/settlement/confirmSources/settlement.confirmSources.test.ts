import { describe, it, expect, beforeEach } from 'vitest';
import {
  confirmSources,
  type ConfirmSourcesRequest,
  type HandlerDeps,
  type IdempotencyRecord,
  type SettlementRecord,
  type SourceRecord,
} from './settlement.confirmSources.handler.js';

interface Harness {
  deps: HandlerDeps;
  settlements: Map<string, SettlementRecord>;
  sources: SourceRecord[];
  idem: Map<string, IdempotencyRecord>;
}

function makeHarness(): Harness {
  const settlements = new Map<string, SettlementRecord>();
  settlements.set('stl-1', { settlementId: 'stl-1', tenantId: 't-1', status: 'open' });
  settlements.set('stl-closed', { settlementId: 'stl-closed', tenantId: 't-1', status: 'closed' });
  const sources: SourceRecord[] = [];
  const idem = new Map<string, IdempotencyRecord>();
  let seq = 0;

  const deps: HandlerDeps = {
    settlementRepo: {
      async findSettlement(tenantId, settlementId) {
        const rec = settlements.get(settlementId);
        if (!rec || rec.tenantId !== tenantId) return null;
        return rec;
      },
      async listSources(tenantId, settlementId) {
        return sources.filter((s) => s.tenantId === tenantId && s.settlementId === settlementId);
      },
      async insertSources(records) {
        sources.push(...records);
      },
    },
    idempotencyRepo: {
      async find(tenantId, idempotencyKey) {
        return idem.get(`${tenantId}:${idempotencyKey}`) ?? null;
      },
      async save(record) {
        idem.set(`${record.tenantId}:${record.idempotencyKey}`, record);
      },
    },
    now: () => new Date('2024-05-01T00:00:00.000Z'),
    newId: () => {
      seq += 1;
      return `id-${seq}`;
    },
  };

  return { deps, settlements, sources, idem };
}

function baseRequest(): ConfirmSourcesRequest {
  return {
    tenantId: 't-1',
    settlementId: 'stl-1',
    idempotencyKey: 'idem-1',
    sources: [
      {
        sourceId: 'src-a',
        kind: 'bank',
        amountCents: 1500,
        currency: 'USD',
        occurredAt: '2024-04-30T10:00:00.000Z',
      },
      {
        sourceId: 'src-b',
        kind: 'gateway',
        amountCents: 2500,
        currency: 'USD',
        occurredAt: '2024-04-30T11:00:00.000Z',
      },
    ],
  };
}

describe('settlement.confirmSources', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness();
  });

  it('confirms sources on the happy path', async () => {
    const result = await confirmSources(baseRequest(), h.deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.settlementId).toBe('stl-1');
    expect(result.value.confirmed).toHaveLength(2);
    expect(result.value.totalAmountCents).toBe(4000);
    expect(result.value.idempotentReplay).toBe(false);
    expect(h.sources).toHaveLength(2);
    expect(h.idem.size).toBe(1);
  });

  it('rejects invalid arguments', async () => {
    const bad = await confirmSources(
      { tenantId: 't-1', settlementId: 'stl-1', idempotencyKey: 'k', sources: [] },
      h.deps,
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('INVALID_ARGUMENT');

    const badAmount = baseRequest();
    badAmount.sources[0] = { ...badAmount.sources[0], amountCents: -5 };
    const r2 = await confirmSources(badAmount, h.deps);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await confirmSources(null, h.deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission', async () => {
    const first = await confirmSources(baseRequest(), h.deps);
    expect(first.ok).toBe(true);
    const second = await confirmSources(baseRequest(), h.deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.totalAmountCents).toBe(4000);
    expect(h.sources).toHaveLength(2);
  });

  it('rejects idempotency key reuse with different payload', async () => {
    const first = await confirmSources(baseRequest(), h.deps);
    expect(first.ok).toBe(true);
    const mutated = baseRequest();
    mutated.sources[0] = { ...mutated.sources[0], amountCents: 9999 };
    const second = await confirmSources(mutated, h.deps);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns SETTLEMENT_NOT_FOUND for unknown settlement', async () => {
    const req = baseRequest();
    req.settlementId = 'missing';
    const result = await confirmSources(req, h.deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('SETTLEMENT_NOT_FOUND');
  });

  it('returns SOURCE_CONFLICT when a source is already confirmed', async () => {
    const first = await confirmSources(baseRequest(), h.deps);
    expect(first.ok).toBe(true);
    const req = baseRequest();
    req.idempotencyKey = 'idem-2';
    req.sources = [req.sources[0]];
    const result = await confirmSources(req, h.deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('SOURCE_CONFLICT');
  });
});
