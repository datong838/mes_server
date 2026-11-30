import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';
import {
  handler,
  validateRequest,
  fetchImpact,
  type ImpactGetRequest,
} from './customerConfirmation.impact.get.handler.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CONF_ID = '22222222-2222-4222-8222-222222222222';
const BIZ_DATE = '2024-05-01';

function makeClient(rows: unknown[]): Pool {
  const query = vi.fn().mockResolvedValue({ rows });
  return { query } as unknown as Pool;
}

describe('customerConfirmation.impact.get', () => {
  it('正常路径：带 tenant + 锚定位返回影响项', async () => {
    const client = makeClient([
      {
        impact_id: '33333333-3333-4333-8333-333333333333',
        impact_type: 'INVENTORY',
        ref_type: 'SKU',
        ref_id: 'SKU-1',
        quantity: '5',
        status: 'ACTIVE',
      },
    ]);

    const res = await handler(client, {
      tenantId: TENANT,
      customerConfirmationId: CONF_ID,
      businessDate: BIZ_DATE,
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.total).toBe(1);
      expect(res.data.items[0]?.quantity).toBe(5);
      expect(res.data.tenantId).toBe(TENANT);
    }
    expect((client.query as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    const args = (client.query as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(args[1]).toEqual([TENANT, CONF_ID, BIZ_DATE]);
  });

  it('参数非法：缺少 tenant / 锚定位 / 日期格式错误', async () => {
    const client = makeClient([]);

    const noTenant = await handler(client, {
      customerConfirmationId: CONF_ID,
      businessDate: BIZ_DATE,
    });
    expect(noTenant.ok).toBe(false);
    if (!noTenant.ok) expect(noTenant.error.code).toBe('TENANT_REQUIRED');

    const noAnchor = await handler(client, {
      tenantId: TENANT,
      businessDate: BIZ_DATE,
    });
    expect(noAnchor.ok).toBe(false);
    if (!noAnchor.ok) expect(noAnchor.error.code).toBe('ANCHOR_REQUIRED');

    const badDate = await handler(client, {
      tenantId: TENANT,
      customerConfirmationId: CONF_ID,
      businessDate: '2024-13-40',
    });
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.error.code).toBe('INVALID_ARGUMENT');

    expect((client.query as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('重复提交（幂等）：相同入参多次调用结果一致且查询参数稳定', async () => {
    const rows = [
      {
        impact_id: '33333333-3333-4333-8333-333333333333',
        impact_type: 'INVENTORY',
        ref_type: 'SKU',
        ref_id: 'SKU-1',
        quantity: 2,
        status: 'ACTIVE',
      },
    ];
    const client = makeClient(rows);
    const req: ImpactGetRequest = {
      tenantId: TENANT,
      customerConfirmationId: CONF_ID,
      businessDate: BIZ_DATE,
    };

    const first = await handler(client, req);
    const second = await handler(client, req);

    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    const calls = (client.query as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.length).toBe(2);
    expect(calls[0]?.[1]).toEqual(calls[1]?.[1]);
  });

  it('validateRequest 与 fetchImpact 直接调用', async () => {
    const v = validateRequest({ tenantId: TENANT, customerConfirmationId: CONF_ID, businessDate: BIZ_DATE });
    expect(v.ok).toBe(true);

    const client = makeClient([]);
    const items = await fetchImpact(client, {
      tenantId: TENANT,
      customerConfirmationId: CONF_ID,
      businessDate: BIZ_DATE,
    });
    expect(items).toEqual([]);
  });
});
