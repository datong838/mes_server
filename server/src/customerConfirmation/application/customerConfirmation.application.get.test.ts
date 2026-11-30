import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';
import {
  handler,
  validateRequest,
  fetchApplication,
  type GetApplicationRequest,
} from './customerConfirmation.application.get.handler.js';

const TENANT = 'tenant-abc';
const APP_ID = '11111111-2222-3333-4444-555555555555';
const BIZ_DATE = '2024-05-01';

interface Row {
  tenant_id: string;
  application_id: string;
  business_date: string;
  customer_id: string;
  status: string;
  confirmation_type: string;
  created_at: Date;
  updated_at: Date;
}

function makeRow(): Row {
  return {
    tenant_id: TENANT,
    application_id: APP_ID,
    business_date: BIZ_DATE,
    customer_id: 'cust-1',
    status: 'CONFIRMED',
    confirmation_type: 'SALES_ORDER',
    created_at: new Date('2024-05-01T01:00:00Z'),
    updated_at: new Date('2024-05-01T02:00:00Z'),
  };
}

function makePool(rows: Row[]): { pool: Pool; query: ReturnType<typeof vi.fn> } {
  const query = vi.fn().mockResolvedValue({ rows });
  const pool = { query } as unknown as Pool;
  return { pool, query };
}

const validReq: GetApplicationRequest = {
  tenantId: TENANT,
  applicationId: APP_ID,
  businessDate: BIZ_DATE,
};

describe('customerConfirmation.application.get', () => {
  it('returns the application on the happy path (tenant + partition anchored)', async () => {
    const { pool, query } = makePool([makeRow()]);
    const result = await handler(pool, validReq);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.application.applicationId).toBe(APP_ID);
      expect(result.data.application.tenantId).toBe(TENANT);
      expect(result.data.application.businessDate).toBe(BIZ_DATE);
      expect(result.data.application.createdAt).toBe('2024-05-01T01:00:00.000Z');
    }

    // Key guard: query must pin tenant_id, business_date and application_id.
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('tenant_id = $1');
    expect(sql).toContain('business_date = $2::date');
    expect(sql).toContain('application_id = $3::uuid');
    expect(params).toEqual([TENANT, BIZ_DATE, APP_ID]);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT and never hits the DB', async () => {
    const { pool, query } = makePool([]);

    const missingTenant = await handler(pool, {
      applicationId: APP_ID,
      businessDate: BIZ_DATE,
    });
    expect(missingTenant.ok).toBe(false);
    if (!missingTenant.ok) expect(missingTenant.error.code).toBe('INVALID_ARGUMENT');

    const badId = await handler(pool, {
      tenantId: TENANT,
      applicationId: 'not-a-uuid',
      businessDate: BIZ_DATE,
    });
    expect(badId.ok).toBe(false);
    if (!badId.ok) expect(badId.error.code).toBe('INVALID_ARGUMENT');

    const badDate = await handler(pool, {
      tenantId: TENANT,
      applicationId: APP_ID,
      businessDate: '2024-13-40',
    });
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.error.code).toBe('INVALID_ARGUMENT');

    expect(query).not.toHaveBeenCalled();
  });

  it('is idempotent: repeated identical reads return the same result', async () => {
    const { pool, query } = makePool([makeRow()]);

    const first = await handler(pool, validReq);
    const second = await handler(pool, validReq);

    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    expect(query).toHaveBeenCalledTimes(2);
    // Both calls use identical anchored parameters.
    const call1 = query.mock.calls[0] as [string, unknown[]];
    const call2 = query.mock.calls[1] as [string, unknown[]];
    expect(call1[1]).toEqual(call2[1]);
  });

  it('returns NOT_FOUND when no row matches the anchored key', async () => {
    const { pool } = makePool([]);
    const result = await handler(pool, validReq);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('NOT_FOUND');
  });

  it('validateRequest normalizes tenant and lowercases the application id', () => {
    const v = validateRequest({
      tenantId: `  ${TENANT}  `,
      applicationId: APP_ID.toUpperCase(),
      businessDate: BIZ_DATE,
    });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.value.tenantId).toBe(TENANT);
      expect(v.value.applicationId).toBe(APP_ID);
    }
  });

  it('fetchApplication maps a DB row to the response shape', async () => {
    const { pool } = makePool([makeRow()]);
    const app = await fetchApplication(pool, validReq);
    expect(app).not.toBeNull();
    expect(app?.customerId).toBe('cust-1');
    expect(app?.status).toBe('CONFIRMED');
    expect(app?.confirmationType).toBe('SALES_ORDER');
  });
});
