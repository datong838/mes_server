import { describe, expect, it, beforeEach } from 'vitest';
import {
  createClearActualHoldHandler,
  type ActualHoldRecord,
  type ClearActualHoldRequest,
  type Clock,
  type IdempotencyRecord,
  type IdempotencyRepo,
  type ResourceRepo,
} from './resource.clearActualHold.handler.js';

class InMemoryResourceRepo implements ResourceRepo {
  readonly holds = new Map<string, ActualHoldRecord>();

  seed(hold: ActualHoldRecord): void {
    this.holds.set(`${hold.tenantId}:${hold.holdId}`, { ...hold });
  }

  async findHold(tenantId: string, holdId: string): Promise<ActualHoldRecord | null> {
    const found = this.holds.get(`${tenantId}:${holdId}`);
    return found ? { ...found } : null;
  }

  async markCleared(
    tenantId: string,
    holdId: string,
    operatorId: string,
    reason: string | null,
    clearedAt: string,
  ): Promise<ActualHoldRecord> {
    const key = `${tenantId}:${holdId}`;
    const current = this.holds.get(key);
    if (!current) {
      throw new Error(`hold not found: ${holdId}`);
    }
    const updated: ActualHoldRecord = {
      ...current,
      status: 'cleared',
      clearedAt,
      clearedBy: operatorId,
      clearReason: reason,
    };
    this.holds.set(key, updated);
    return { ...updated };
  }
}

class InMemoryIdempotencyRepo implements IdempotencyRepo {
  readonly store = new Map<string, IdempotencyRecord>();

  async get(tenantId: string, idempotencyKey: string): Promise<IdempotencyRecord | null> {
    const found = this.store.get(`${tenantId}:${idempotencyKey}`);
    return found ? { ...found } : null;
  }

  async put(record: IdempotencyRecord): Promise<void> {
    this.store.set(`${record.tenantId}:${record.idempotencyKey}`, { ...record });
  }
}

class FixedClock implements Clock {
  constructor(private readonly iso: string) {}
  now(): Date {
    return new Date(this.iso);
  }
}

const baseHold: ActualHoldRecord = {
  tenantId: 'tenant-1',
  holdId: 'hold-1',
  resourceKind: 'material',
  resourceId: 'mat-1',
  status: 'active',
  clearedAt: null,
  clearedBy: null,
  clearReason: null,
};

const baseRequest: ClearActualHoldRequest = {
  tenantId: 'tenant-1',
  resourceKind: 'material',
  resourceId: 'mat-1',
  holdId: 'hold-1',
  reason: 'stock replenished',
  operatorId: 'user-1',
  idempotencyKey: 'idem-1',
};

function buildHandler() {
  const resourceRepo = new InMemoryResourceRepo();
  const idempotencyRepo = new InMemoryIdempotencyRepo();
  resourceRepo.seed(baseHold);
  const handler = createClearActualHoldHandler({
    resourceRepo,
    idempotencyRepo,
    clock: new FixedClock('2024-05-01T10:00:00.000Z'),
    newTraceId: () => 'trace-fixed',
  });
  return { handler, resourceRepo, idempotencyRepo };
}

describe('resource.clearActualHold handler', () => {
  let ctx: ReturnType<typeof buildHandler>;

  beforeEach(() => {
    ctx = buildHandler();
  });

  it('clears an active hold on the happy path', async () => {
    const res = await ctx.handler({ ...baseRequest });
    expect(res.status).toBe(200);
    if (res.status !== 200) return;
    const body = res.body as unknown as Record<string, unknown>;
    expect(body['holdId']).toBe('hold-1');
    expect(body['cleared']).toBe(true);
    expect(body['alreadyCleared']).toBe(false);
    expect(body['clearedAt']).toBe('2024-05-01T10:00:00.000Z');
    expect(body['traceId']).toBe('trace-fixed');
    const stored = await ctx.resourceRepo.findHold('tenant-1', 'hold-1');
    expect(stored?.status).toBe('cleared');
    expect(stored?.clearedBy).toBe('user-1');
    expect(stored?.clearReason).toBe('stock replenished');
  });

  it('rejects invalid arguments with 400', async () => {
    const res = await ctx.handler({ tenantId: 'tenant-1', resourceKind: 'unknown' });
    expect(res.status).toBe(400);
    const body = res.body as unknown as Record<string, unknown>;
    expect(body['code']).toBe('INVALID_ARGUMENT');
    const stored = await ctx.resourceRepo.findHold('tenant-1', 'hold-1');
    expect(stored?.status).toBe('active');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const first = await ctx.handler({ ...baseRequest });
    expect(first.status).toBe(200);
    const second = await ctx.handler({ ...baseRequest });
    expect(second.status).toBe(200);
    if (first.status !== 200 || second.status !== 200) return;
    const firstBody = first.body as unknown as Record<string, unknown>;
    const secondBody = second.body as unknown as Record<string, unknown>;
    expect(secondBody['clearedAt']).toBe(firstBody['clearedAt']);
    expect(secondBody['alreadyCleared']).toBe(firstBody['alreadyCleared']);
    expect(ctx.idempotencyRepo.store.size).toBe(1);
  });

  it('returns 409 when idempotency key is reused with a different payload', async () => {
    const first = await ctx.handler({ ...baseRequest });
    expect(first.status).toBe(200);
    const conflict = await ctx.handler({ ...baseRequest, reason: 'different reason' });
    expect(conflict.status).toBe(409);
    const body = conflict.body as unknown as Record<string, unknown>;
    expect(body['code']).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns 404 when the hold does not exist', async () => {
    const res = await ctx.handler({ ...baseRequest, holdId: 'missing-hold' });
    expect(res.status).toBe(404);
    const body = res.body as unknown as Record<string, unknown>;
    expect(body['code']).toBe('HOLD_NOT_FOUND');
  });
});
