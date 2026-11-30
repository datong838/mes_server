import { describe, expect, it } from 'vitest';
import {
  PackageGetHandler,
  validateRequest,
  type PackageRepo,
  type PackageRow,
} from './customerConfirmation.package.get.handler.js';

const TENANT = 'tenant-001';
const CUSTOMER = 'cust-001';
const DATE = '2024-06-01';
const PKG = '11111111-1111-4111-8111-111111111111';

function makeRow(overrides: Partial<PackageRow> = {}): PackageRow {
  return {
    tenant_id: TENANT,
    customer_id: CUSTOMER,
    business_date: DATE,
    package_id: PKG,
    status: 'CONFIRMED',
    items: [{ itemId: 'i1', sku: 'SKU-1', quantity: 2, unit: 'EA' }],
    updated_at: '2024-06-01T10:00:00.000Z',
    ...overrides,
  };
}

class InMemoryRepo implements PackageRepo {
  public calls: Array<{
    tenantId: string;
    customerId: string;
    businessDate: string;
    packageId?: string;
  }> = [];
  private readonly rows: PackageRow[];

  constructor(rows: PackageRow[]) {
    this.rows = rows;
  }

  async findByAnchor(params: {
    tenantId: string;
    customerId: string;
    businessDate: string;
    packageId?: string;
  }): Promise<PackageRow | null> {
    this.calls.push(params);
    const found = this.rows.find(
      (r) =>
        r.tenant_id === params.tenantId &&
        r.customer_id === params.customerId &&
        r.business_date === params.businessDate &&
        (params.packageId === undefined || r.package_id === params.packageId),
    );
    return found ?? null;
  }
}

describe('customerConfirmation.package.get', () => {
  it('returns the package on the happy path with tenant + anchor keys', async () => {
    const repo = new InMemoryRepo([makeRow()]);
    const handler = new PackageGetHandler(repo);

    const result = await handler.handle({
      tenantId: TENANT,
      customerId: CUSTOMER,
      businessDate: DATE,
      packageId: PKG,
    });

    expect(result.ok).toBe(true);
    expect(result.data?.packageId).toBe(PKG);
    expect(result.data?.status).toBe('CONFIRMED');
    expect(result.data?.items).toHaveLength(1);
    expect(repo.calls).toHaveLength(1);
    expect(repo.calls[0]).toMatchObject({
      tenantId: TENANT,
      customerId: CUSTOMER,
      businessDate: DATE,
    });
  });

  it('rejects invalid arguments (missing tenant / bad date / bad packageId)', async () => {
    const repo = new InMemoryRepo([makeRow()]);
    const handler = new PackageGetHandler(repo);

    const missingTenant = await handler.handle({
      customerId: CUSTOMER,
      businessDate: DATE,
    });
    expect(missingTenant.ok).toBe(false);
    expect(missingTenant.code).toBe('INVALID_ARGUMENT');

    const badDate = await handler.handle({
      tenantId: TENANT,
      customerId: CUSTOMER,
      businessDate: '2024-13-40',
    });
    expect(badDate.ok).toBe(false);
    expect(badDate.code).toBe('INVALID_ARGUMENT');

    const badPkg = await handler.handle({
      tenantId: TENANT,
      customerId: CUSTOMER,
      businessDate: DATE,
      packageId: 'not-a-uuid',
    });
    expect(badPkg.ok).toBe(false);
    expect(badPkg.code).toBe('INVALID_ARGUMENT');

    // No repo access should happen for invalid input.
    expect(repo.calls).toHaveLength(0);
  });

  it('is idempotent on repeated identical requests', async () => {
    const repo = new InMemoryRepo([makeRow()]);
    const handler = new PackageGetHandler(repo);
    const req = {
      tenantId: TENANT,
      customerId: CUSTOMER,
      businessDate: DATE,
      packageId: PKG,
    };

    const first = await handler.handle(req);
    const second = await handler.handle(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.data).toEqual(first.data);
    expect(repo.calls).toHaveLength(2);
  });

  it('returns NOT_FOUND when no row matches the anchor', async () => {
    const repo = new InMemoryRepo([]);
    const handler = new PackageGetHandler(repo);

    const result = await handler.handle({
      tenantId: TENANT,
      customerId: CUSTOMER,
      businessDate: DATE,
    });

    expect(result.ok).toBe(false);
    expect(result.code).toBe('NOT_FOUND');
  });

  it('validateRequest trims and normalizes valid input', () => {
    const res = validateRequest({
      tenantId: `  ${TENANT}  `,
      customerId: ` ${CUSTOMER} `,
      businessDate: DATE,
    });
    expect(res.ok).toBe(true);
    expect(res.data).toEqual({
      tenantId: TENANT,
      customerId: CUSTOMER,
      businessDate: DATE,
    });
  });
});
