import { describe, expect, it, beforeEach } from 'vitest';
import {
  InMemoryDemandDraftRepo,
  createReviseDraftHandler,
  type DemandDraftRecord,
  type ReviseDraftRequest,
} from './demand.reviseDraft.handler.js';

const TENANT = 'tenant-001';
const DEMAND = 'demand-001';

function seedDraft(repo: InMemoryDemandDraftRepo, overrides: Partial<DemandDraftRecord> = {}): DemandDraftRecord {
  const record: DemandDraftRecord = {
    demandId: DEMAND,
    tenantId: TENANT,
    title: 'Original title',
    description: 'Original description',
    status: 'draft',
    revision: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    updatedBy: 'user-seed',
    ...overrides,
  };
  repo.seed(record);
  return record;
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    tenantId: TENANT,
    demandId: DEMAND,
    expectedRevision: 1,
    title: 'Revised title',
    description: 'Revised description',
    operatorId: 'user-42',
    idempotencyKey: 'idem-key-1',
    ...overrides,
  };
}

describe('demand.reviseDraft handler', () => {
  let repo: InMemoryDemandDraftRepo;
  let handler: ReturnType<typeof createReviseDraftHandler>;

  beforeEach(() => {
    repo = new InMemoryDemandDraftRepo();
    handler = createReviseDraftHandler(repo);
  });

  it('revises a draft successfully and bumps revision', async () => {
    seedDraft(repo);
    const envelope = await handler(baseRequest(), { requestId: 'req-1' });

    expect(envelope.requestId).toBe('req-1');
    expect(envelope.result.ok).toBe(true);
    if (!envelope.result.ok) return;

    expect(envelope.result.value.demandId).toBe(DEMAND);
    expect(envelope.result.value.revision).toBe(2);
    expect(envelope.result.value.status).toBe('revising');
    expect(envelope.result.value.idempotentReplay).toBe(false);

    const stored = await repo.findById(TENANT, DEMAND);
    expect(stored?.title).toBe('Revised title');
    expect(stored?.description).toBe('Revised description');
    expect(stored?.revision).toBe(2);
    expect(stored?.updatedBy).toBe('user-42');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    seedDraft(repo);

    const missingTenant = await handler({ ...baseRequest(), tenantId: '' });
    expect(missingTenant.result.ok).toBe(false);
    if (!missingTenant.result.ok) {
      expect(missingTenant.result.error.code).toBe('INVALID_ARGUMENT');
      expect(missingTenant.result.error.details?.field).toBe('tenantId');
    }

    const badRevision = await handler({ ...baseRequest(), expectedRevision: -1 });
    expect(badRevision.result.ok).toBe(false);
    if (!badRevision.result.ok) {
      expect(badRevision.result.error.code).toBe('INVALID_ARGUMENT');
      expect(badRevision.result.error.details?.field).toBe('expectedRevision');
    }

    const noFields = await handler({ ...baseRequest(), title: undefined, description: undefined });
    expect(noFields.result.ok).toBe(false);
    if (!noFields.result.ok) {
      expect(noFields.result.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('not-an-object');
    expect(notObject.result.ok).toBe(false);
    if (!notObject.result.ok) {
      expect(notObject.result.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission with same idempotencyKey', async () => {
    seedDraft(repo);
    const req = baseRequest();

    const first = await handler(req);
    expect(first.result.ok).toBe(true);
    if (!first.result.ok) return;
    expect(first.result.value.revision).toBe(2);
    expect(first.result.value.idempotentReplay).toBe(false);

    const second = await handler(req);
    expect(second.result.ok).toBe(true);
    if (!second.result.ok) return;
    expect(second.result.value.revision).toBe(2);
    expect(second.result.value.idempotentReplay).toBe(true);
    expect(second.result.value.updatedAt).toBe(first.result.value.updatedAt);

    const stored = await repo.findById(TENANT, DEMAND);
    expect(stored?.revision).toBe(2);
  });

  it('returns REVISION_CONFLICT when expectedRevision is stale', async () => {
    seedDraft(repo, { revision: 5 });
    const envelope = await handler(baseRequest({ expectedRevision: 4 }));
    expect(envelope.result.ok).toBe(false);
    if (!envelope.result.ok) {
      expect(envelope.result.error.code).toBe('REVISION_CONFLICT');
      expect(envelope.result.error.details?.currentRevision).toBe(5);
    }
  });

  it('returns NOT_FOUND for unknown demand and INVALID_STATE for non-revisable status', async () => {
    const missing = await handler(baseRequest({ demandId: 'demand-unknown' }));
    expect(missing.result.ok).toBe(false);
    if (!missing.result.ok) {
      expect(missing.result.error.code).toBe('NOT_FOUND');
    }

    seedDraft(repo, { status: 'submitted' });
    const invalidState = await handler(baseRequest({ idempotencyKey: 'idem-key-2' }));
    expect(invalidState.result.ok).toBe(false);
    if (!invalidState.result.ok) {
      expect(invalidState.result.error.code).toBe('INVALID_STATE');
    }
  });
});
