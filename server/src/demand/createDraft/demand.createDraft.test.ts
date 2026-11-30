import { describe, expect, it } from 'vitest';
import {
  InMemoryDemandDraftRepo,
  createDemandCreateDraftHandler,
  type Clock,
  type CreateDraftInput,
  type IdGenerator,
} from './demand.createDraft.handler.js';

function fixedClock(iso: string): Clock {
  return { now: () => new Date(iso) };
}

function seqIds(prefix: string): IdGenerator {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `${prefix}-${n}`;
    },
  };
}

function baseInput(overrides: Partial<CreateDraftInput> = {}): CreateDraftInput {
  return {
    tenantId: 'tenant-001',
    requesterId: 'user-001',
    title: 'Need a new dashboard',
    description: 'Realtime KPI dashboard for the ops team',
    priority: 'HIGH',
    expectedDeliveryDate: '2025-06-30',
    idempotencyKey: 'idem-001',
    ...overrides,
  };
}

function buildHandler() {
  const repo = new InMemoryDemandDraftRepo();
  const handler = createDemandCreateDraftHandler({
    repo,
    clock: fixedClock('2025-01-01T00:00:00.000Z'),
    idGenerator: seqIds('demand'),
  });
  return { repo, handler };
}

describe('demand.createDraft handler', () => {
  it('creates a draft on the happy path', async () => {
    const { handler } = buildHandler();
    const result = await handler(baseInput());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.replayed).toBe(false);
    expect(result.value.id).toBe('demand-1');
    expect(result.value.status).toBe('DRAFT');
    expect(result.value.tenantId).toBe('tenant-001');
    expect(result.value.requesterId).toBe('user-001');
    expect(result.value.title).toBe('Need a new dashboard');
    expect(result.value.priority).toBe('HIGH');
    expect(result.value.expectedDeliveryDate).toBe('2025-06-30');
    expect(result.value.createdAt).toBe('2025-01-01T00:00:00.000Z');
    expect(result.value.updatedAt).toBe('2025-01-01T00:00:00.000Z');
  });

  it('applies defaults when optional fields are omitted', async () => {
    const { handler } = buildHandler();
    const result = await handler({
      tenantId: 'tenant-001',
      requesterId: 'user-002',
      title: 'Minimal demand',
      idempotencyKey: 'idem-min',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.priority).toBe('NORMAL');
    expect(result.value.description).toBe('');
    expect(result.value.expectedDeliveryDate).toBeNull();
  });

  it('rejects invalid arguments', async () => {
    const { handler } = buildHandler();

    const missingTitle = await handler(baseInput({ title: '   ' }));
    expect(missingTitle.ok).toBe(false);
    if (!missingTitle.ok) {
      expect(missingTitle.error.code).toBe('MISSING_FIELD');
      expect(missingTitle.error.field).toBe('title');
    }

    const badPriority = await handler(baseInput({ priority: 'EXTREME' as never }));
    expect(badPriority.ok).toBe(false);
    if (!badPriority.ok) {
      expect(badPriority.error.code).toBe('INVALID_PRIORITY');
    }

    const badDate = await handler(baseInput({ expectedDeliveryDate: '2025-02-30' }));
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.error.code).toBe('INVALID_DATE');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission', async () => {
    const { handler } = buildHandler();

    const first = await handler(baseInput());
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }

    const second = await handler(baseInput());
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    expect(second.replayed).toBe(true);
    expect(second.value.id).toBe(first.value.id);
    expect(second.value.createdAt).toBe(first.value.createdAt);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const { handler } = buildHandler();

    const first = await handler(baseInput());
    expect(first.ok).toBe(true);

    const conflicting = await handler(baseInput({ title: 'Different title' }));
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.error.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(conflicting.error.field).toBe('idempotencyKey');
    }
  });
});
