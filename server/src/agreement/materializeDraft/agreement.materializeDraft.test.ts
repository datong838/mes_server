import { describe, expect, it } from 'vitest';
import {
  createMaterializeDraftHandler,
  validateRequest,
  type AgreementDraftRow,
  type AgreementRepo,
  type MaterializeDraftResponse,
} from './agreement.materializeDraft.handler.js';

interface StoredIdempotency {
  tenantId: string;
  key: string;
  result: MaterializeDraftResponse;
}

function makeRepo(seed: AgreementDraftRow[]): AgreementRepo & {
  rows: Map<string, AgreementDraftRow>;
  idempotency: StoredIdempotency[];
} {
  const rows = new Map<string, AgreementDraftRow>();
  for (const r of seed) {
    rows.set(`${r.tenantId}:${r.id}`, r);
  }
  const idempotency: StoredIdempotency[] = [];
  return {
    rows,
    idempotency,
    async findById(tenantId: string, draftId: string) {
      return rows.get(`${tenantId}:${draftId}`) ?? null;
    },
    async findByIdempotencyKey(tenantId: string, key: string) {
      const hit = idempotency.find((i) => i.tenantId === tenantId && i.key === key);
      return hit ? hit.result : null;
    },
    async saveMaterialized(row, key, _actorId, result) {
      rows.set(`${row.tenantId}:${row.id}`, row);
      idempotency.push({ tenantId: row.tenantId, key, result });
    },
  };
}

function seedDraft(overrides: Partial<AgreementDraftRow> = {}): AgreementDraftRow {
  return {
    id: 'draft-1',
    tenantId: 'tenant-a',
    title: 'Service Agreement',
    body: 'This is the agreement body.',
    status: 'draft',
    version: 1,
    materializedAt: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const fixedClock = { now: () => new Date('2024-06-01T12:00:00.000Z') };
const fixedIds = { next: () => 'agreement-xyz' };

const validBody = {
  tenantId: 'tenant-a',
  draftId: 'draft-1',
  idempotencyKey: 'idem-key-0001',
  actorId: 'user-1',
};

describe('agreement.materializeDraft', () => {
  it('materializes a draft on the happy path', async () => {
    const repo = makeRepo([seedDraft()]);
    const handler = createMaterializeDraftHandler({ repo, clock: fixedClock, ids: fixedIds });
    const res = await handler({ body: validBody });
    expect(res.status).toBe(201);
    const body = res.body as MaterializeDraftResponse;
    expect(body.agreementId).toBe('agreement-xyz');
    expect(body.status).toBe('materialized');
    expect(body.version).toBe(2);
    expect(body.materializedAt).toBe('2024-06-01T12:00:00.000Z');
    expect(body.idempotentReplay).toBe(false);
    expect(repo.rows.get('tenant-a:agreement-xyz')?.status).toBe('materialized');
  });

  it('rejects invalid arguments with 400', async () => {
    const repo = makeRepo([seedDraft()]);
    const handler = createMaterializeDraftHandler({ repo, clock: fixedClock, ids: fixedIds });
    const res = await handler({ body: { tenantId: '', draftId: 'draft-1' } });
    expect(res.status).toBe(400);
    const body = res.body as { error: { code: string } };
    expect(body.error.code).toBe('INVALID_ARGUMENT');

    const direct = validateRequest(null);
    expect(direct.ok).toBe(false);
    if (!direct.ok) {
      expect(direct.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission with same key', async () => {
    const repo = makeRepo([seedDraft()]);
    const handler = createMaterializeDraftHandler({ repo, clock: fixedClock, ids: fixedIds });
    const first = await handler({ body: validBody });
    expect(first.status).toBe(201);
    const second = await handler({ body: validBody });
    expect(second.status).toBe(200);
    const body = second.body as MaterializeDraftResponse;
    expect(body.idempotentReplay).toBe(true);
    expect(body.agreementId).toBe('agreement-xyz');
    expect(repo.idempotency).toHaveLength(1);
  });

  it('returns 404 when draft is missing', async () => {
    const repo = makeRepo([]);
    const handler = createMaterializeDraftHandler({ repo, clock: fixedClock, ids: fixedIds });
    const res = await handler({ body: validBody });
    expect(res.status).toBe(404);
    const body = res.body as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });
});
