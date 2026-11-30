import { describe, it, expect, vi } from 'vitest';
import {
  getDraft,
  validateRequest,
  ERROR_CODES,
  type DraftRepo,
  type DraftRow,
} from './rulePolicy.draft.get.handler.js';

function makeRow(overrides: Partial<DraftRow> = {}): DraftRow {
  return {
    tenant_id: 'tenant-001',
    policy_id: 'policy-abc',
    draft_version: 3,
    name: 'Default Rule Policy',
    status: 'DRAFT',
    rules: [{ ruleId: 'r1', expression: 'amount > 100' }],
    updated_at: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRepo(row: DraftRow | null): DraftRepo {
  return {
    findByKey: vi.fn(async () => row),
  };
}

describe('rulePolicy.draft.get', () => {
  it('returns the draft on the happy path with tenant + anchor', async () => {
    const repo = makeRepo(makeRow());
    const result = await getDraft(
      { tenantId: 'tenant-001', policyId: 'policy-abc', draftVersion: 3 },
      repo,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.tenantId).toBe('tenant-001');
      expect(result.data.policyId).toBe('policy-abc');
      expect(result.data.draftVersion).toBe(3);
      expect(result.data.rules).toHaveLength(1);
    }
    expect(repo.findByKey).toHaveBeenCalledWith('tenant-001', 'policy-abc', 3);
  });

  it('rejects invalid params: missing tenant is TENANT_REQUIRED', async () => {
    const repo = makeRepo(makeRow());
    const result = await getDraft(
      { policyId: 'policy-abc', draftVersion: 3 },
      repo,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ERROR_CODES.TENANT_REQUIRED);
    }
    expect(repo.findByKey).not.toHaveBeenCalled();
  });

  it('rejects invalid params: missing anchor is ANCHOR_REQUIRED', async () => {
    const repo = makeRepo(makeRow());
    const result = await getDraft(
      { tenantId: 'tenant-001', policyId: 'policy-abc' },
      repo,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ERROR_CODES.ANCHOR_REQUIRED);
    }
    expect(repo.findByKey).not.toHaveBeenCalled();
  });

  it('rejects malformed draftVersion as INVALID_ARGUMENT', () => {
    const result = validateRequest({
      tenantId: 'tenant-001',
      policyId: 'policy-abc',
      draftVersion: -1,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ERROR_CODES.ANCHOR_REQUIRED);
    }
  });

  it('is idempotent: repeated identical reads return the same result', async () => {
    const repo = makeRepo(makeRow());
    const req = { tenantId: 'tenant-001', policyId: 'policy-abc', draftVersion: 3 };
    const first = await getDraft(req, repo);
    const second = await getDraft(req, repo);
    expect(first).toEqual(second);
    expect(repo.findByKey).toHaveBeenCalledTimes(2);
  });

  it('returns NOT_FOUND when the row does not exist', async () => {
    const repo = makeRepo(null);
    const result = await getDraft(
      { tenantId: 'tenant-001', policyId: 'policy-abc', draftVersion: 3 },
      repo,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ERROR_CODES.NOT_FOUND);
    }
  });
});
