import { describe, it, expect, beforeEach } from 'vitest';
import {
  handler,
  __resetIdempotencyStoreForTest,
  ListErrorCode,
  type ResolutionRepo,
  type ResolutionItem,
} from './quality.exemptionBasis.resolutions.list.handler.js';

function makeItem(overrides: Partial<ResolutionItem> = {}): ResolutionItem {
  return {
    resolutionId: 'res-1',
    tenantId: 'tenant-a',
    exemptionBasisId: 'basis-1',
    resolutionKind: 'APPROVE',
    status: 'ACTIVE',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    decidedBy: 'user-1',
    decidedAt: '2024-01-02T00:00:00.000Z',
    remark: null,
    ...overrides,
  };
}

interface CapturedQuery {
  tenantId: string;
  exemptionBasisId: string;
  effectiveFrom: string;
  effectiveTo: string;
  status?: ResolutionItem['status'];
  resolutionKind?: ResolutionItem['resolutionKind'];
  offset: number;
  limit: number;
}

function makeRepo(
  items: ResolutionItem[],
  total: number,
): { repo: ResolutionRepo; calls: CapturedQuery[] } {
  const calls: CapturedQuery[] = [];
  const repo: ResolutionRepo = {
    async listByAnchor(query) {
      calls.push(query);
      return { items, total };
    },
  };
  return { repo, calls };
}

const baseRequest = {
  tenantId: 'tenant-a',
  exemptionBasisId: 'basis-1',
  effectiveFrom: '2024-01-01',
  effectiveTo: '2024-12-31',
};

describe('quality.exemptionBasis.resolutions.list handler', () => {
  beforeEach(() => {
    __resetIdempotencyStoreForTest();
  });

  it('returns paginated list with tenant + anchor passed to repo', async () => {
    const item = makeItem();
    const { repo, calls } = makeRepo([item], 1);

    const res = await handler(
      { ...baseRequest, page: 2, pageSize: 10, status: 'ACTIVE' },
      repo,
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('LIST');
    expect(res.data.tenantId).toBe('tenant-a');
    expect(res.data.exemptionBasisId).toBe('basis-1');
    expect(res.data.items).toHaveLength(1);
    expect(res.data.page).toBe(2);
    expect(res.data.pageSize).toBe(10);
    expect(res.data.total).toBe(1);
    expect(res.data.idempotencyKey).toBeNull();

    expect(calls).toHaveLength(1);
    expect(calls[0].tenantId).toBe('tenant-a');
    expect(calls[0].exemptionBasisId).toBe('basis-1');
    expect(calls[0].effectiveFrom).toBe('2024-01-01');
    expect(calls[0].effectiveTo).toBe('2024-12-31');
    expect(calls[0].status).toBe('ACTIVE');
    expect(calls[0].offset).toBe(10);
    expect(calls[0].limit).toBe(10);
  });

  it('rejects invalid request payloads with INVALID_REQUEST', async () => {
    const { repo, calls } = makeRepo([], 0);

    const notObject = await handler('nope', repo);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe(ListErrorCode.INVALID_REQUEST);
    }

    const missingTenant = await handler(
      { exemptionBasisId: 'basis-1', effectiveFrom: '2024-01-01', effectiveTo: '2024-12-31' },
      repo,
    );
    expect(missingTenant.ok).toBe(false);
    if (!missingTenant.ok) {
      expect(missingTenant.error.code).toBe(ListErrorCode.INVALID_REQUEST);
    }

    const badDate = await handler(
      { ...baseRequest, effectiveFrom: '2024/01/01' },
      repo,
    );
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.error.code).toBe(ListErrorCode.INVALID_REQUEST);
    }

    const reversedRange = await handler(
      { ...baseRequest, effectiveFrom: '2024-12-31', effectiveTo: '2024-01-01' },
      repo,
    );
    expect(reversedRange.ok).toBe(false);
    if (!reversedRange.ok) {
      expect(reversedRange.error.code).toBe(ListErrorCode.DATE_RANGE_INVALID);
    }

    expect(calls).toHaveLength(0);
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const item = makeItem();
    const { repo, calls } = makeRepo([item], 1);
    const req = { ...baseRequest, idempotencyKey: 'idem-1' };

    const first = await handler(req, repo);
    const second = await handler(req, repo);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
    expect(second.data.idempotencyKey).toBe('idem-1');
    expect(calls).toHaveLength(1);

    const conflicting = await handler(
      { ...req, effectiveTo: '2025-12-31' },
      repo,
    );
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.error.code).toBe(ListErrorCode.INVALID_REQUEST);
    }
    expect(calls).toHaveLength(1);
  });

  it('maps repository failures to REPO_FAILURE', async () => {
    const repo: ResolutionRepo = {
      async listByAnchor() {
        throw new Error('db down');
      },
    };
    const res = await handler(baseRequest, repo);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe(ListErrorCode.REPO_FAILURE);
      expect(res.error.message).toBe('db down');
    }
  });
});
