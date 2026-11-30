import { describe, expect, it } from 'vitest';
import {
  createInMemoryPublishRepo,
  createTransportRoutePublishHandler,
  type PublishRouteRequest,
  type RouteDraftRecord,
} from './transport.route.publish.handler.js';

function makeDraft(overrides: Partial<RouteDraftRecord> = {}): RouteDraftRecord {
  return {
    draftId: 'draft-1',
    routeId: 'route-1',
    status: 'DRAFT',
    version: 1,
    ...overrides,
  };
}

function makeRequest(overrides: Partial<PublishRouteRequest> = {}): PublishRouteRequest {
  return {
    routeId: 'route-1',
    draftId: 'draft-1',
    operatorId: 'op-1',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

function fixedDeps(drafts: RouteDraftRecord[]) {
  let seq = 0;
  return {
    repo: createInMemoryPublishRepo(drafts),
    newId: () => `receipt-${++seq}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

describe('transport.route.publish handler', () => {
  it('publishes a draft and returns a receipt', async () => {
    const handler = createTransportRoutePublishHandler(fixedDeps([makeDraft()]));
    const res = await handler(makeRequest());

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('published');
    expect(res.data.status).toBe('PUBLISHED');
    expect(res.data.receiptId).toBe('receipt-1');
    expect(res.data.routeId).toBe('route-1');
    expect(res.data.draftId).toBe('draft-1');
    expect(res.data.idempotencyKey).toBe('idem-1');
    expect(res.data.publishedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.data.effectiveFrom).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const handler = createTransportRoutePublishHandler(fixedDeps([makeDraft()]));

    const missingRoute = await handler(makeRequest({ routeId: '' }));
    expect(missingRoute.ok).toBe(false);
    if (missingRoute.ok) return;
    expect(missingRoute.error.code).toBe('INVALID_ARGUMENT');

    const badDate = await handler(
      makeRequest({ effectiveFrom: 'not-a-date' }),
    );
    expect(badDate.ok).toBe(false);
    if (badDate.ok) return;
    expect(badDate.error.code).toBe('INVALID_ARGUMENT');

    const badKey = await handler(makeRequest({ idempotencyKey: '   ' }));
    expect(badKey.ok).toBe(false);
    if (badKey.ok) return;
    expect(badKey.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const handler = createTransportRoutePublishHandler(fixedDeps([makeDraft()]));

    const first = await handler(makeRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(makeRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.publishedAt).toBe(first.data.publishedAt);
  });

  it('returns NOT_FOUND when the draft does not exist', async () => {
    const handler = createTransportRoutePublishHandler(fixedDeps([]));
    const res = await handler(makeRequest());

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('NOT_FOUND');
  });

  it('returns CONFLICT when draft routeId mismatches', async () => {
    const handler = createTransportRoutePublishHandler(
      fixedDeps([makeDraft({ routeId: 'route-other' })]),
    );
    const res = await handler(makeRequest());

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('CONFLICT');
  });
});
