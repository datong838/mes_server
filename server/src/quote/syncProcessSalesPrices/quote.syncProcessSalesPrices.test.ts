import { describe, it, expect, beforeEach } from 'vitest';
import {
  createSyncProcessSalesPricesHandler,
  InMemoryQuoteSyncRepo,
  QuoteSyncError,
  QuoteSyncErrorCode,
  type HandlerContext,
  type SyncProcessSalesPricesRequest,
} from './quote.syncProcessSalesPrices.handler.js';

const TENANT = 'tenant-001';

function makeCtx(overrides: Partial<HandlerContext> = {}): HandlerContext {
  return {
    principal: {
      tenantId: TENANT,
      userId: 'user-001',
      permissions: ['quote:processSalesPrice:sync'],
    },
    now: () => new Date('2024-06-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeRequest(
  overrides: Partial<SyncProcessSalesPricesRequest> = {},
): SyncProcessSalesPricesRequest {
  return {
    requestId: 'req-0001',
    tenantId: TENANT,
    operatorId: 'user-001',
    sourceBatchNo: 'batch-20240601',
    items: [
      {
        processCode: 'PROC-CUT',
        salesPrice: 1200,
        currency: 'CNY',
        effectiveDate: '2024-06-01',
      },
      {
        processCode: 'PROC-WELD',
        salesPrice: 3500,
        effectiveDate: '2024-06-01',
      },
    ],
    ...overrides,
  };
}

describe('quote.syncProcessSalesPrices', () => {
  let repo: InMemoryQuoteSyncRepo;
  let handler: ReturnType<typeof createSyncProcessSalesPricesHandler>;

  beforeEach(() => {
    repo = new InMemoryQuoteSyncRepo();
    handler = createSyncProcessSalesPricesHandler({ repo });
  });

  it('正常路径：首次同步插入全部条目', async () => {
    const res = await handler(makeRequest(), makeCtx());

    expect(res.requestId).toBe('req-0001');
    expect(res.tenantId).toBe(TENANT);
    expect(res.total).toBe(2);
    expect(res.inserted).toBe(2);
    expect(res.updated).toBe(0);
    expect(res.unchanged).toBe(0);
    expect(res.replayed).toBe(false);
    expect(res.items.map((i) => i.status)).toEqual(['inserted', 'inserted']);
    expect(res.items[1]?.currency).toBe('CNY');

    const stored = await repo.findPrice(TENANT, 'PROC-CUT');
    expect(stored?.salesPrice).toBe(1200);
  });

  it('正常路径：二次同步相同内容为 unchanged，变更内容为 updated', async () => {
    await handler(makeRequest(), makeCtx());

    const second = await handler(
      makeRequest({ requestId: 'req-0002' }),
      makeCtx(),
    );
    expect(second.unchanged).toBe(2);
    expect(second.inserted).toBe(0);
    expect(second.updated).toBe(0);

    const third = await handler(
      makeRequest({
        requestId: 'req-0003',
        items: [
          {
            processCode: 'PROC-CUT',
            salesPrice: 1500,
            currency: 'CNY',
            effectiveDate: '2024-07-01',
          },
        ],
      }),
      makeCtx(),
    );
    expect(third.updated).toBe(1);
    expect(third.items[0]?.status).toBe('updated');

    const stored = await repo.findPrice(TENANT, 'PROC-CUT');
    expect(stored?.salesPrice).toBe(1500);
    expect(stored?.effectiveDate).toBe('2024-07-01');
  });

  it('参数非法：items 为空数组时抛出 INVALID_ARGUMENT', async () => {
    await expect(
      handler(makeRequest({ items: [] }), makeCtx()),
    ).rejects.toMatchObject({
      code: QuoteSyncErrorCode.INVALID_ARGUMENT,
    });
  });

  it('参数非法：salesPrice 非整数 / effectiveDate 非法 / processCode 重复', async () => {
    await expect(
      handler(
        makeRequest({
          items: [
            {
              processCode: 'PROC-CUT',
              salesPrice: 12.5,
              effectiveDate: '2024-06-01',
            },
          ],
        }),
        makeCtx(),
      ),
    ).rejects.toBeInstanceOf(QuoteSyncError);

    await expect(
      handler(
        makeRequest({
          items: [
            {
              processCode: 'PROC-CUT',
              salesPrice: 100,
              effectiveDate: '2024-13-40',
            },
          ],
        }),
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: QuoteSyncErrorCode.INVALID_ARGUMENT });

    await expect(
      handler(
        makeRequest({
          items: [
            {
              processCode: 'PROC-CUT',
              salesPrice: 100,
              effectiveDate: '2024-06-01',
            },
            {
              processCode: 'PROC-CUT',
              salesPrice: 200,
              effectiveDate: '2024-06-01',
            },
          ],
        }),
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: QuoteSyncErrorCode.INVALID_ARGUMENT });
  });

  it('参数非法：缺少鉴权主体或权限不足返回 UNAUTHORIZED', async () => {
    await expect(
      handler(makeRequest(), { now: () => new Date() }),
    ).rejects.toMatchObject({ code: QuoteSyncErrorCode.UNAUTHORIZED });

    await expect(
      handler(
        makeRequest(),
        makeCtx({
          principal: {
            tenantId: TENANT,
            userId: 'user-001',
            permissions: [],
          },
        }),
      ),
    ).rejects.toMatchObject({ code: QuoteSyncErrorCode.UNAUTHORIZED });
  });

  it('重复提交（幂等）：相同 requestId 与内容返回 replayed 且不重复写入', async () => {
    const first = await handler(makeRequest(), makeCtx());
    expect(first.replayed).toBe(false);

    const second = await handler(makeRequest(), makeCtx());
    expect(second.replayed).toBe(true);
    expect(second.inserted).toBe(first.inserted);
    expect(second.total).toBe(first.total);
    expect(second.items).toEqual(first.items);
  });

  it('重复提交（幂等冲突）：相同 requestId 但内容不同返回 CONFLICT', async () => {
    await handler(makeRequest(), makeCtx());

    await expect(
      handler(
        makeRequest({
          items: [
            {
              processCode: 'PROC-CUT',
              salesPrice: 9999,
              effectiveDate: '2024-06-01',
            },
          ],
        }),
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: QuoteSyncErrorCode.CONFLICT });
  });
});
