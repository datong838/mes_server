import { describe, expect, it, beforeEach } from 'vitest';
import {
  createWithdrawApprovalHandler,
  type AuditRepo,
  type DraftRecord,
  type DraftRepo,
  type HandlerDeps,
  type IdempotencyRepo,
  type WithdrawApprovalResponse,
} from './draft.withdrawApproval.handler.js';

interface InMemoryStore {
  drafts: Map<string, DraftRecord>;
  idempotency: Map<string, WithdrawApprovalResponse>;
  audits: Array<Record<string, unknown>>;
}

function key(tenantId: string, id: string): string {
  return `${tenantId}::${id}`;
}

function buildDeps(store: InMemoryStore): HandlerDeps {
  const draftRepo: DraftRepo = {
    async findById(tenantId, draftId) {
      return store.drafts.get(key(tenantId, draftId)) ?? null;
    },
    async updateStatus(tenantId, draftId, expectedVersion, nextStatus) {
      const existing = store.drafts.get(key(tenantId, draftId));
      if (!existing || existing.version !== expectedVersion) {
        return null;
      }
      const updated: DraftRecord = {
        ...existing,
        status: nextStatus,
        version: existing.version + 1,
        updatedAt: new Date().toISOString(),
      };
      store.drafts.set(key(tenantId, draftId), updated);
      return updated;
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async get(tenantId, idemKey) {
      return store.idempotency.get(key(tenantId, idemKey)) ?? null;
    },
    async put(tenantId, idemKey, value) {
      store.idempotency.set(key(tenantId, idemKey), value);
    },
  };

  const auditRepo: AuditRepo = {
    async append(entry) {
      store.audits.push({ ...entry });
    },
  };

  return {
    draftRepo,
    idempotencyRepo,
    auditRepo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

function seedDraft(store: InMemoryStore, status: DraftRecord['status'] = 'pending_approval'): DraftRecord {
  const draft: DraftRecord = {
    draftId: 'draft_001',
    tenantId: 'tenant_001',
    status,
    version: 3,
    updatedAt: '2023-12-31T00:00:00.000Z',
  };
  store.drafts.set(key(draft.tenantId, draft.draftId), draft);
  return draft;
}

function validRequest() {
  return {
    draftId: 'draft_001',
    tenantId: 'tenant_001',
    operatorId: 'user_001',
    reason: 'need to revise content',
    idempotencyKey: 'idem-key-0001',
  };
}

let store: InMemoryStore;

beforeEach(() => {
  store = { drafts: new Map(), idempotency: new Map(), audits: [] };
});

describe('draft.withdrawApproval handler', () => {
  it('withdraws a pending approval draft successfully', async () => {
    seedDraft(store);
    const handler = createWithdrawApprovalHandler(buildDeps(store));

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    const body = result.body as WithdrawApprovalResponse;
    expect(body.draftId).toBe('draft_001');
    expect(body.status).toBe('withdrawn');
    expect(body.version).toBe(4);
    expect(body.idempotentReplay).toBe(false);
    expect(store.audits).toHaveLength(1);
    expect(store.audits[0]?.action).toBe('draft.withdrawApproval');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    seedDraft(store);
    const handler = createWithdrawApprovalHandler(buildDeps(store));

    const result = await handler({ ...validRequest(), draftId: '' });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    const body = result.body as { code: string };
    expect(body.code).toBe('INVALID_ARGUMENT');
    expect(store.audits).toHaveLength(0);
  });

  it('replays the same idempotency key without double withdrawal', async () => {
    seedDraft(store);
    const handler = createWithdrawApprovalHandler(buildDeps(store));

    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const firstBody = first.body as WithdrawApprovalResponse;
    const secondBody = second.body as WithdrawApprovalResponse;
    expect(secondBody.idempotentReplay).toBe(true);
    expect(secondBody.version).toBe(firstBody.version);
    expect(store.audits).toHaveLength(1);
  });

  it('returns DRAFT_NOT_FOUND when draft does not exist', async () => {
    const handler = createWithdrawApprovalHandler(buildDeps(store));

    const result = await handler(validRequest());

    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    expect((result.body as { code: string }).code).toBe('DRAFT_NOT_FOUND');
  });

  it('rejects withdrawal when draft is not pending approval', async () => {
    seedDraft(store, 'approved');
    const handler = createWithdrawApprovalHandler(buildDeps(store));

    const result = await handler(validRequest());

    expect(result.ok).toBe(false);
    expect(result.status).toBe(409);
    expect((result.body as { code: string }).code).toBe('INVALID_STATE_TRANSITION');
  });
});
