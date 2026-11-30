import { describe, it, expect, vi } from 'vitest';
import {
  createRevisionGetHandler,
  createRevisionGetService,
  RevisionGetErrorCode,
  type CustomerAuthorityRevision,
  type RevisionRepo,
} from './customerAuthority.revision.get.handler.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '22222222-2222-4222-8222-222222222222';
const REVISION = '33333333-3333-4333-8333-333333333333';
const EFFECTIVE_DATE = '2024-06-01';

function makeRow(overrides: Partial<CustomerAuthorityRevision> = {}): CustomerAuthorityRevision {
  return {
    tenantId: TENANT,
    customerId: CUSTOMER,
    revisionId: REVISION,
    effectiveDate: EFFECTIVE_DATE,
    authorityLevel: 'L2',
    status: 'ACTIVE',
    revisionNo: 1,
    createdAt: '2024-06-01T00:00:00.000Z',
    updatedAt: '2024-06-01T00:00:00.000Z',
    ...overrides,
  };
}

function validRequest() {
  return {
    tenantId: TENANT,
    customerId: CUSTOMER,
    revisionId: REVISION,
    effectiveDate: EFFECTIVE_DATE,
  };
}

function buildHandler(repo: RevisionRepo) {
  const service = createRevisionGetService(repo);
  return createRevisionGetHandler(service);
}

describe('customerAuthority.revision.get', () => {
  it('returns the revision on the happy path with full anchor', async () => {
    const row = makeRow();
    const findByAnchor = vi.fn(async () => row);
    const handler = buildHandler({ findByAnchor });

    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(true);
    expect(result.data?.revision).toEqual(row);
    expect(findByAnchor).toHaveBeenCalledTimes(1);
    expect(findByAnchor).toHaveBeenCalledWith({
      tenantId: TENANT,
      customerId: CUSTOMER,
      effectiveDate: EFFECTIVE_DATE,
      revisionId: REVISION,
    });
  });

  it('rejects invalid input (missing tenant / bad uuid / bad date) with INVALID_INPUT', async () => {
    const findByAnchor = vi.fn(async () => makeRow());
    const handler = buildHandler({ findByAnchor });

    const missingTenant = await handler.handle({
      customerId: CUSTOMER,
      revisionId: REVISION,
      effectiveDate: EFFECTIVE_DATE,
    });
    expect(missingTenant.ok).toBe(false);
    expect(missingTenant.error?.code).toBe(RevisionGetErrorCode.INVALID_INPUT);

    const badUuid = await handler.handle({
      ...validRequest(),
      customerId: 'not-a-uuid',
    });
    expect(badUuid.ok).toBe(false);
    expect(badUuid.error?.code).toBe(RevisionGetErrorCode.INVALID_INPUT);

    const badDate = await handler.handle({
      ...validRequest(),
      effectiveDate: '2024/06/01',
    });
    expect(badDate.ok).toBe(false);
    expect(badDate.error?.code).toBe(RevisionGetErrorCode.INVALID_INPUT);

    expect(findByAnchor).not.toHaveBeenCalled();
  });

  it('is idempotent on repeated submissions (same anchor returns same result, no side effects)', async () => {
    const row = makeRow();
    const findByAnchor = vi.fn(async () => row);
    const handler = buildHandler({ findByAnchor });

    const first = await handler.handle(validRequest());
    const second = await handler.handle(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.data).toEqual(first.data);
    expect(findByAnchor).toHaveBeenCalledTimes(2);
    // Read path: identical anchor args on both calls.
    expect(findByAnchor.mock.calls[0]).toEqual(findByAnchor.mock.calls[1]);
  });

  it('returns NOT_FOUND when no row matches the anchor', async () => {
    const findByAnchor = vi.fn(async () => null);
    const handler = buildHandler({ findByAnchor });

    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(RevisionGetErrorCode.NOT_FOUND);
  });

  it('enforces tenant isolation: a row from another tenant is treated as NOT_FOUND', async () => {
    const foreign = makeRow({ tenantId: '99999999-9999-4999-8999-999999999999' });
    const findByAnchor = vi.fn(async () => foreign);
    const handler = buildHandler({ findByAnchor });

    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(RevisionGetErrorCode.NOT_FOUND);
  });
});
