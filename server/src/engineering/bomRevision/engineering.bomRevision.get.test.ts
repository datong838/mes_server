import { describe, it, expect, beforeEach } from 'vitest';
import {
  createGetBomRevisionHandler,
  InMemoryBomRevisionRepo,
  BomRevisionGetError,
  BomRevisionGetErrorCode,
  type BomRevisionRecord,
  type GetBomRevisionHandler,
} from './engineering.bomRevision.get.handler.js';

const TENANT = 'tenant-001';
const BOM = 'bom-001';
const REV = 'rev-001';

function makeRecord(overrides: Partial<BomRevisionRecord> = {}): BomRevisionRecord {
  return {
    tenantId: TENANT,
    bomId: BOM,
    revisionId: REV,
    revisionCode: 'A',
    status: 'released',
    effectiveFrom: '2024-01-01T00:00:00.000Z',
    effectiveTo: null,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-02T00:00:00.000Z',
    ...overrides,
  };
}

describe('engineering.bomRevision.get', () => {
  let repo: InMemoryBomRevisionRepo;
  let handler: GetBomRevisionHandler;

  beforeEach(() => {
    repo = new InMemoryBomRevisionRepo();
    repo.seed(makeRecord());
    handler = createGetBomRevisionHandler({ repo });
  });

  it('returns the revision for a valid tenant+bom+revision anchor (normal path)', async () => {
    const res = await handler({ tenantId: TENANT, bomId: BOM, revisionId: REV });
    expect(res.revision.tenantId).toBe(TENANT);
    expect(res.revision.bomId).toBe(BOM);
    expect(res.revision.revisionId).toBe(REV);
    expect(res.revision.revisionCode).toBe('A');
    expect(res.revision.status).toBe('released');
  });

  it('rejects invalid arguments (missing tenant / bad shape)', async () => {
    await expect(handler({ bomId: BOM, revisionId: REV })).rejects.toMatchObject({
      code: BomRevisionGetErrorCode.INVALID_ARGUMENT,
    });
    await expect(handler({ tenantId: '', bomId: BOM, revisionId: REV })).rejects.toMatchObject({
      code: BomRevisionGetErrorCode.INVALID_ARGUMENT,
    });
    await expect(handler({ tenantId: TENANT, bomId: BOM, revisionId: REV, extra: 1 })).rejects.toMatchObject({
      code: BomRevisionGetErrorCode.INVALID_ARGUMENT,
    });
    await expect(handler(null)).rejects.toBeInstanceOf(BomRevisionGetError);
  });

  it('is idempotent: repeated identical reads return the same result', async () => {
    const input = { tenantId: TENANT, bomId: BOM, revisionId: REV };
    const first = await handler(input);
    const second = await handler(input);
    expect(second).toEqual(first);
  });

  it('does not leak across tenants (anchor isolation)', async () => {
    await expect(
      handler({ tenantId: 'tenant-999', bomId: BOM, revisionId: REV }),
    ).rejects.toMatchObject({ code: BomRevisionGetErrorCode.NOT_FOUND });
  });
});
