import { describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient, QueryResult } from 'pg';
import {
  createMasterUomCreateDraftPgRepo,
  newDraftId,
  type EvidenceRecord,
  type IdempotencyRecord,
  type MasterUomCreateDraftRepo,
  type OutboxRecord,
  type PolicyRecord,
  type ReceiptRecord,
  type UomRecord,
} from './master.uom.createDraft.pg-repo.js';

interface FakeRow {
  [key: string]: unknown;
}

interface FakeQueryResult {
  rows: FakeRow[];
  rowCount: number;
}

function makeResult(rows: FakeRow[], rowCount?: number): FakeQueryResult {
  return { rows, rowCount: rowCount ?? rows.length };
}

interface FakeDb {
  records: Map<string, FakeRow>;
  idempotency: Map<string, FakeRow>;
  receipts: Map<string, FakeRow>;
  outbox: Map<string, FakeRow>;
}

function createFakePool(db: FakeDb): Pool {
  const query = async (text: string, params?: unknown[]): Promise<FakeQueryResult> => {
    const p = params ?? [];
    const sql = text.trim();
    if (sql.startsWith('SELECT id, kind, data, version, created_at, updated_at FROM records_data')) {
      const kind = String(p[0]);
      const id = String(p[1]);
      const row = db.records.get(`${kind}::${id}`);
      return makeResult(row ? [row] : []);
    }
    if (sql.startsWith('INSERT INTO records_data')) {
      const id = String(p[0]);
      const kind = String(p[1]);
      const data = p[2] as Record<string, unknown>;
      const version = Number(p[3]);
      const createdAt = String(p[4]);
      const updatedAt = String(p[5]);
      const row: FakeRow = {
        id,
        kind,
        data,
        version,
        created_at: createdAt,
        updated_at: updatedAt,
      };
      db.records.set(`${kind}::${id}`, row);
      return makeResult([row]);
    }
    if (sql.startsWith('UPDATE records_data')) {
      const data = p[0] as Record<string, unknown>;
      const updatedAt = String(p[1]);
      const kind = String(p[2]);
      const id = String(p[3]);
      const expected = Number(p[4]);
      const key = `${kind}::${id}`;
      const existing = db.records.get(key);
      if (!existing || Number(existing['version']) !== expected) {
        return makeResult([], 0);
      }
      const next: FakeRow = {
        ...existing,
        data,
        version: expected + 1,
        updated_at: updatedAt,
      };
      db.records.set(key, next);
      return makeResult([next], 1);
    }
    if (sql.startsWith('SELECT api, key, request_hash, response, created_at FROM idempotency_data')) {
      const api = String(p[0]);
      const key = String(p[1]);
      const row = db.idempotency.get(`${api}::${key}`);
      return makeResult(row ? [row] : []);
    }
    if (sql.startsWith('INSERT INTO idempotency_data')) {
      const api = String(p[0]);
      const key = String(p[1]);
      const requestHash = String(p[2]);
      const response = p[3] as Record<string, unknown>;
      const createdAt = String(p[4]);
      const row: FakeRow = {
        api,
        key,
        request_hash: requestHash,
        response,
        created_at: createdAt,
      };
      db.idempotency.set(`${api}::${key}`, row);
      return makeResult([row]);
    }
    if (sql.startsWith('SELECT id, api, ref_id, status, payload, created_at FROM receipts_data')) {
      const id = String(p[0]);
      const row = db.receipts.get(id);
      return makeResult(row ? [row] : []);
    }
    if (sql.startsWith('INSERT INTO receipts_data')) {
      const id = String(p[0]);
      const row: FakeRow = {
        id,
        api: String(p[1]),
        ref_id: String(p[2]),
        status: String(p[3]),
        payload: p[4] as Record<string, unknown>,
        created_at: String(p[5]),
      };
      db.receipts.set(id, row);
      return makeResult([row]);
    }
    if (sql.startsWith('INSERT INTO outbox_data')) {
      const id = String(p[0]);
      const row: FakeRow = {
        id,
        api: String(p[1]),
        topic: String(p[2]),
        payload: p[3] as Record<string, unknown>,
        created_at: String(p[4]),
      };
      db.outbox.set(id, row);
      return makeResult([row]);
    }
    if (sql.startsWith('SELECT id FROM records_data')) {
      const kind = String(p[0]);
      const id = String(p[1]);
      const row = db.records.get(`${kind}::${id}`);
      return makeResult(row ? [{ id }] : []);
    }
    throw new Error(`unexpected sql: ${sql}`);
  };

  const client = {
    query: query as unknown as PoolClient['query'],
    release: vi.fn(),
  } as unknown as PoolClient;

  const pool = {
    connect: async (): Promise<PoolClient> => client,
    query: query as unknown as Pool['query'],
  } as unknown as Pool;

  return pool;
}

function makeDeps() {
  const db: FakeDb = {
    records: new Map(),
    idempotency: new Map(),
    receipts: new Map(),
    outbox: new Map(),
  };
  const pool = createFakePool(db);
  const fixedNow = new Date('2026-01-01T00:00:00.000Z');
  return {
    db,
    deps: {
      pool,
      tenantId: '22222222-2222-4222-8222-222222222222',
      now: () => fixedNow,
    },
  };
}

function makeUom(id: string): UomRecord {
  return {
    id,
    code: 'KG',
    name: 'Kilogram',
    precision: 3,
    status: 'draft',
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('master.uom.createDraft pg-repo', () => {
  it('正常路径：uom/evidence/policy/idempotency/receipt/outbox 全链路可用', async () => {
    const { deps } = makeDeps();
    const repo: MasterUomCreateDraftRepo = createMasterUomCreateDraftPgRepo(deps);

    const uomId = newDraftId();
    const inserted = await repo.uomRepository.insert(makeUom(uomId));
    expect(inserted.id).toBe(uomId);
    expect(inserted.version).toBe(1);
    expect(inserted.createdAt).toBe('2026-01-01T00:00:00.000Z');

    const loaded = await repo.uomRepository.get(uomId);
    expect(loaded).not.toBeNull();
    expect(loaded?.code).toBe('KG');
    expect(loaded?.status).toBe('draft');

    const accessible = await repo.isAccessibleRevision(uomId);
    expect(accessible).toBe(true);

    const evidence: EvidenceRecord = {
      id: newDraftId(),
      refType: 'uom',
      refId: uomId,
      payload: { note: 'draft created' },
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const evInserted = await repo.evidenceRepository.insert(evidence);
    expect(evInserted.refId).toBe(uomId);
    expect(evInserted.payload).toEqual({ note: 'draft created' });

    const policy: PolicyRecord = {
      id: newDraftId(),
      code: 'UOM_DEFAULT',
      rules: { allowDraft: true },
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const polInserted = await repo.policyRepository.insert(policy);
    expect(polInserted.code).toBe('UOM_DEFAULT');

    const idem: IdempotencyRecord = {
      key: 'k-1',
      api: 'master.uom.createDraft',
      requestHash: 'hash-1',
      response: { ok: true },
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const idemPut = await repo.idempotencyStore.put(idem);
    expect(idemPut.requestHash).toBe('hash-1');
    const idemGet = await repo.idempotencyStore.get('master.uom.createDraft', 'k-1');
    expect(idemGet?.response).toEqual({ ok: true });

    const receipt: ReceiptRecord = {
      id: newDraftId(),
      api: 'master.uom.createDraft',
      refId: uomId,
      status: 'committed',
      payload: { uomId },
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const rcInserted = await repo.receipts.insert(receipt);
    expect(rcInserted.status).toBe('committed');
    const rcLoaded = await repo.receipts.get(receipt.id);
    expect(rcLoaded?.refId).toBe(uomId);

    const outbox: OutboxRecord = {
      id: newDraftId(),
      api: 'master.uom.createDraft',
      topic: 'master.uom.draft.created',
      payload: { uomId },
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const obInserted = await repo.outbox.insert(outbox);
    expect(obInserted.topic).toBe('master.uom.draft.created');
  });

  it('参数非法：空 revisionId 不可访问，未知 id 返回 null', async () => {
    const { deps } = makeDeps();
    const repo = createMasterUomCreateDraftPgRepo(deps);

    expect(await repo.isAccessibleRevision('')).toBe(false);
    expect(await repo.isAccessibleRevision('missing-id')).toBe(false);
    expect(await repo.uomRepository.get('missing-id')).toBeNull();
    expect(await repo.evidenceRepository.get('missing-id')).toBeNull();
    expect(await repo.policyRepository.get('missing-id')).toBeNull();
    expect(await repo.idempotencyStore.get('master.uom.createDraft', 'missing')).toBeNull();
    expect(await repo.receipts.get('missing-id')).toBeNull();
  });

  it('重复提交（幂等）：同 api+key 覆盖写入，CAS 版本冲突返回 false', async () => {
    const { deps } = makeDeps();
    const repo = createMasterUomCreateDraftPgRepo(deps);

    const uomId = newDraftId();
    await repo.uomRepository.insert(makeUom(uomId));

    const first: IdempotencyRecord = {
      key: 'dup-key',
      api: 'master.uom.createDraft',
      requestHash: 'hash-a',
      response: { ok: true, n: 1 },
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    await repo.idempotencyStore.put(first);
    const second: IdempotencyRecord = {
      key: 'dup-key',
      api: 'master.uom.createDraft',
      requestHash: 'hash-b',
      response: { ok: true, n: 2 },
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const stored = await repo.idempotencyStore.put(second);
    expect(stored.requestHash).toBe('hash-b');
    const reread = await repo.idempotencyStore.get('master.uom.createDraft', 'dup-key');
    expect(reread?.response).toEqual({ ok: true, n: 2 });

    const current = await repo.uomRepository.get(uomId);
    expect(current).not.toBeNull();
    if (!current) {
      throw new Error('uom missing');
    }
    const updated: UomRecord = { ...current, name: 'Kilogram (updated)' };
    const ok = await repo.uomRepository.updateWithVersion(updated, current.version);
    expect(ok).toBe(true);
    const stale = await repo.uomRepository.updateWithVersion(updated, current.version);
    expect(stale).toBe(false);
  });
});
