import { describe, expect, it } from 'vitest';
import {
  bindAcceptanceProvenance,
  type AcceptanceProvenanceRecord,
  type AcceptanceRow,
  type HandlerDeps,
  type ProvenanceRepo,
  type SettlementRow,
} from './settlement.bindAcceptanceProvenance.handler.js';

interface FakeState {
  settlements: Map<string, SettlementRow>;
  acceptances: Map<string, AcceptanceRow>;
  provenance: Map<string, AcceptanceProvenanceRecord>;
}

function makeRepo(state: FakeState): ProvenanceRepo {
  return {
    async findSettlementById(id: string): Promise<SettlementRow | null> {
      return state.settlements.get(id) ?? null;
    },
    async findAcceptanceById(id: string): Promise<AcceptanceRow | null> {
      return state.acceptances.get(id) ?? null;
    },
    async findByIdempotencyKey(key: string): Promise<AcceptanceProvenanceRecord | null> {
      for (const rec of state.provenance.values()) {
        if (rec.idempotencyKey === key) {
          return rec;
        }
      }
      return null;
    },
    async insertProvenance(record: AcceptanceProvenanceRecord): Promise<AcceptanceProvenanceRecord> {
      state.provenance.set(record.id, record);
      return record;
    },
  };
}

function makeDeps(): HandlerDeps {
  const state: FakeState = {
    settlements: new Map([['stl-1', { id: 'stl-1', status: 'open' }]]),
    acceptances: new Map([['acc-1', { id: 'acc-1', settlementId: 'stl-1', status: 'accepted' }]]),
    provenance: new Map(),
  };
  let seq = 0;
  return {
    repo: makeRepo(state),
    clock: { now: () => new Date('2024-05-01T00:00:00.000Z') },
    idGen: { next: () => `prov-${++seq}` },
  };
}

const validRequest = {
  settlementId: 'stl-1',
  acceptanceId: 'acc-1',
  provenanceRef: 'ipfs://bafy-provenance',
  boundBy: 'user-42',
  idempotencyKey: 'idem-001',
};

describe('settlement.bindAcceptanceProvenance', () => {
  it('binds provenance on the happy path', async () => {
    const deps = makeDeps();
    const result = await bindAcceptanceProvenance(validRequest, deps);
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.data?.idempotentReplay).toBe(false);
    expect(result.data?.record.settlementId).toBe('stl-1');
    expect(result.data?.record.acceptanceId).toBe('acc-1');
    expect(result.data?.record.provenanceRef).toBe('ipfs://bafy-provenance');
    expect(result.data?.record.boundAt).toBe('2024-05-01T00:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();
    const missing = await bindAcceptanceProvenance({ settlementId: 'stl-1' }, deps);
    expect(missing.ok).toBe(false);
    expect(missing.error?.code).toBe('INVALID_ARGUMENT');

    const badDate = await bindAcceptanceProvenance(
      { ...validRequest, boundAt: 'not-a-date' },
      deps,
    );
    expect(badDate.ok).toBe(false);
    expect(badDate.error?.code).toBe('INVALID_ARGUMENT');

    const notObject = await bindAcceptanceProvenance('nope', deps);
    expect(notObject.ok).toBe(false);
    expect(notObject.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission', async () => {
    const deps = makeDeps();
    const first = await bindAcceptanceProvenance(validRequest, deps);
    expect(first.ok).toBe(true);
    const second = await bindAcceptanceProvenance(validRequest, deps);
    expect(second.ok).toBe(true);
    expect(second.data?.idempotentReplay).toBe(true);
    expect(second.data?.record.id).toBe(first.data?.record.id);
  });

  it('returns CONFLICT when idempotency key is reused with a different payload', async () => {
    const deps = makeDeps();
    const first = await bindAcceptanceProvenance(validRequest, deps);
    expect(first.ok).toBe(true);
    const conflict = await bindAcceptanceProvenance(
      { ...validRequest, provenanceRef: 'ipfs://other' },
      deps,
    );
    expect(conflict.ok).toBe(false);
    expect(conflict.error?.code).toBe('CONFLICT');
  });

  it('returns NOT_FOUND for unknown settlement', async () => {
    const deps = makeDeps();
    const result = await bindAcceptanceProvenance(
      { ...validRequest, settlementId: 'stl-missing' },
      deps,
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('NOT_FOUND');
  });
});
