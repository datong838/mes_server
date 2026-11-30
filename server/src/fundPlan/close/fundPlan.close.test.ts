import { describe, it, expect, beforeEach } from 'vitest';
import {
  createFundPlanCloseHandler,
  FundPlanCloseService,
  type CloseFundPlanResponse,
  type FundPlanRecord,
  type FundPlanRepo,
  type IdempotencyStore,
  type Clock,
} from './fundPlan.close.handler.js';

class InMemoryRepo implements FundPlanRepo {
  private readonly store = new Map<string, FundPlanRecord>();
  seed(record: FundPlanRecord): void {
    this.store.set(`${record.tenantId}:${record.planId}`, { ...record });
  }
  async findById(tenantId: string, planId: string): Promise<FundPlanRecord | null> {
    const found = this.store.get(`${tenantId}:${planId}`);
    return found ? { ...found } : null;
  }
  async update(record: FundPlanRecord): Promise<void> {
    this.store.set(`${record.tenantId}:${record.planId}`, { ...record });
  }
}

class InMemoryIdempotency implements IdempotencyStore {
  private readonly store = new Map<string, CloseFundPlanResponse>();
  async get(tenantId: string, key: string): Promise<CloseFundPlanResponse | null> {
    const found = this.store.get(`${tenantId}:${key}`);
    return found ? { ...found } : null;
  }
  async put(tenantId: string, key: string, response: CloseFundPlanResponse): Promise<void> {
    this.store.set(`${tenantId}:${key}`, { ...response });
  }
}

const fixedClock: Clock = { now: () => new Date('2024-06-01T00:00:00.000Z') };

function approvedPlan(overrides: Partial<FundPlanRecord> = {}): FundPlanRecord {
  return {
    planId: 'plan-1',
    tenantId: 'tenant-1',
    status: 'APPROVED',
    version: 3,
    closedAt: null,
    closeRemark: null,
    updatedAt: '2024-05-01T00:00:00.000Z',
    ...overrides,
  };
}

let repo: InMemoryRepo;
let idempotency: InMemoryIdempotency;

beforeEach(() => {
  repo = new InMemoryRepo();
  idempotency = new InMemoryIdempotency();
});

describe('fundPlan.close handler', () => {
  it('closes an approved plan successfully', async () => {
    repo.seed(approvedPlan());
    const handler = createFundPlanCloseHandler({ repo, idempotency, clock: fixedClock });
    const res = await handler({ planId: 'plan-1', tenantId: 'tenant-1', operatorId: 'user-1', remark: 'done' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const data = res.body.data as CloseFundPlanResponse;
    expect(data.status).toBe('CLOSED');
    expect(data.version).toBe(4);
    expect(data.closedAt).toBe('2024-06-01T00:00:00.000Z');
    expect(data.idempotentReplay).toBe(false);
    const persisted = await repo.findById('tenant-1', 'plan-1');
    expect(persisted?.status).toBe('CLOSED');
    expect(persisted?.closeRemark).toBe('done');
  });

  it('rejects invalid arguments with 400', async () => {
    const handler = createFundPlanCloseHandler({ repo, idempotency, clock: fixedClock });
    const res = await handler({ planId: '', tenantId: 'tenant-1', operatorId: 'user-1' });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    const error = res.body.error as { code: string };
    expect(error.code).toBe('INVALID_ARGUMENT');
  });

  it('rejects non-object body with 400', async () => {
    const handler = createFundPlanCloseHandler({ repo, idempotency, clock: fixedClock });
    const res = await handler(null);
    expect(res.status).toBe(400);
    expect((res.body.error as { code: string }).code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission with same key', async () => {
    repo.seed(approvedPlan());
    const handler = createFundPlanCloseHandler({ repo, idempotency, clock: fixedClock });
    const payload = { planId: 'plan-1', tenantId: 'tenant-1', operatorId: 'user-1', idempotencyKey: 'idem-1' };
    const first = await handler(payload);
    const second = await handler(payload);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstData = first.body.data as CloseFundPlanResponse;
    const secondData = second.body.data as CloseFundPlanResponse;
    expect(firstData.idempotentReplay).toBe(false);
    expect(secondData.idempotentReplay).toBe(true);
    expect(secondData.version).toBe(firstData.version);
    const persisted = await repo.findById('tenant-1', 'plan-1');
    expect(persisted?.version).toBe(4);
  });

  it('returns 404 when plan not found', async () => {
    const handler = createFundPlanCloseHandler({ repo, idempotency, clock: fixedClock });
    const res = await handler({ planId: 'missing', tenantId: 'tenant-1', operatorId: 'user-1' });
    expect(res.status).toBe(404);
    expect((res.body.error as { code: string }).code).toBe('PLAN_NOT_FOUND');
  });

  it('returns 409 on invalid status transition', async () => {
    repo.seed(approvedPlan({ status: 'DRAFT' }));
    const handler = createFundPlanCloseHandler({ repo, idempotency, clock: fixedClock });
    const res = await handler({ planId: 'plan-1', tenantId: 'tenant-1', operatorId: 'user-1' });
    expect(res.status).toBe(409);
    expect((res.body.error as { code: string }).code).toBe('INVALID_STATUS_TRANSITION');
  });

  it('returns 409 on version conflict', async () => {
    repo.seed(approvedPlan({ version: 5 }));
    const handler = createFundPlanCloseHandler({ repo, idempotency, clock: fixedClock });
    const res = await handler({ planId: 'plan-1', tenantId: 'tenant-1', operatorId: 'user-1', expectedVersion: 3 });
    expect(res.status).toBe(409);
    expect((res.body.error as { code: string }).code).toBe('VERSION_CONFLICT');
  });

  it('service returns idempotency conflict when key reused for another plan', async () => {
    repo.seed(approvedPlan());
    repo.seed(approvedPlan({ planId: 'plan-2' }));
    const service = new FundPlanCloseService({ repo, idempotency, clock: fixedClock });
    const first = await service.close({ planId: 'plan-1', tenantId: 'tenant-1', operatorId: 'user-1', idempotencyKey: 'k1' });
    expect(first.ok).toBe(true);
    const second = await service.close({ planId: 'plan-2', tenantId: 'tenant-1', operatorId: 'user-1', idempotencyKey: 'k1' });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
