import { describe, expect, it, vi } from 'vitest';
import {
  createDeliveryCloseNoticeScopeHandler,
  DeliveryCloseNoticeScopeService,
  type DeliveryCloseNoticeScopeRequest,
  type DeliveryCloseNoticeScopeResponse,
  type IdempotencyRepo,
  type NoticeRepo,
} from './delivery.closeNoticeScope.handler.js';

function makeNoticeRepo(overrides: Partial<NoticeRepo> = {}): NoticeRepo {
  return {
    findNotice: vi.fn(async (tenantId: string, noticeId: string) =>
      tenantId === 't1' && noticeId === 'n1' ? { noticeId, status: 'OPEN' } : null,
    ),
    closeScope: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makeIdempotencyRepo(): IdempotencyRepo {
  const store = new Map<string, { requestHash: string; response: DeliveryCloseNoticeScopeResponse }>();
  return {
    get: vi.fn(async (tenantId: string, key: string) => store.get(`${tenantId}:${key}`) ?? null),
    put: vi.fn(async (tenantId: string, key: string, requestHash: string, response: DeliveryCloseNoticeScopeResponse) => {
      store.set(`${tenantId}:${key}`, { requestHash, response });
    }),
  };
}

const validRequest: DeliveryCloseNoticeScopeRequest = {
  tenantId: 't1',
  noticeId: 'n1',
  scopeType: 'ORG',
  scopeIds: ['org-2', 'org-1'],
  operatorId: 'u1',
  idempotencyKey: 'idem-1',
};

const fixedClock = { now: () => new Date('2024-01-01T00:00:00.000Z') };

describe('delivery.closeNoticeScope', () => {
  it('closes notice scope on the happy path', async () => {
    const noticeRepo = makeNoticeRepo();
    const idempotencyRepo = makeIdempotencyRepo();
    const handler = createDeliveryCloseNoticeScopeHandler({ noticeRepo, idempotencyRepo, clock: fixedClock });

    const result = await handler(validRequest);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe(200);
      expect(result.body.noticeId).toBe('n1');
      expect(result.body.scopeType).toBe('ORG');
      expect(result.body.scopeIds).toEqual(['org-1', 'org-2']);
      expect(result.body.closed).toBe(true);
      expect(result.body.closedAt).toBe('2024-01-01T00:00:00.000Z');
      expect(result.body.idempotentReplay).toBe(false);
    }
    expect(noticeRepo.closeScope).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const handler = createDeliveryCloseNoticeScopeHandler({
      noticeRepo: makeNoticeRepo(),
      idempotencyRepo: makeIdempotencyRepo(),
      clock: fixedClock,
    });

    const badScopeType = await handler({ ...validRequest, scopeType: 'PLANET' });
    expect(badScopeType.ok).toBe(false);
    if (!badScopeType.ok) {
      expect(badScopeType.status).toBe(400);
      expect(badScopeType.body.code).toBe('INVALID_ARGUMENT');
    }

    const emptyScopeIds = await handler({ ...validRequest, scopeIds: [] });
    expect(emptyScopeIds.ok).toBe(false);
    if (!emptyScopeIds.ok) {
      expect(emptyScopeIds.body.code).toBe('INVALID_ARGUMENT');
    }

    const missingKey = await handler({ ...validRequest, idempotencyKey: '' });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.body.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('replays the same response for duplicate submissions (idempotent)', async () => {
    const noticeRepo = makeNoticeRepo();
    const idempotencyRepo = makeIdempotencyRepo();
    const service = new DeliveryCloseNoticeScopeService({ noticeRepo, idempotencyRepo, clock: fixedClock });

    const first = await service.execute(validRequest);
    const second = await service.execute(validRequest);

    expect(first.idempotentReplay).toBe(false);
    expect(second.idempotentReplay).toBe(true);
    expect(second.closedAt).toBe(first.closedAt);
    expect(second.scopeIds).toEqual(first.scopeIds);
    expect(noticeRepo.closeScope).toHaveBeenCalledTimes(1);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const service = new DeliveryCloseNoticeScopeService({
      noticeRepo: makeNoticeRepo(),
      idempotencyRepo: makeIdempotencyRepo(),
      clock: fixedClock,
    });

    await service.execute(validRequest);
    await expect(service.execute({ ...validRequest, scopeIds: ['org-9'] })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      status: 409,
    });
  });

  it('returns NOTICE_NOT_FOUND when the notice does not exist', async () => {
    const handler = createDeliveryCloseNoticeScopeHandler({
      noticeRepo: makeNoticeRepo(),
      idempotencyRepo: makeIdempotencyRepo(),
      clock: fixedClock,
    });

    const result = await handler({ ...validRequest, noticeId: 'missing' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.body.code).toBe('NOTICE_NOT_FOUND');
    }
  });
});
