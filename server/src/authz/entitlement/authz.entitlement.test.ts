import { describe, expect, it } from 'vitest';
import {
  createEntitlementHandler,
  EntitlementError,
  type AuditLogEntry,
  type EntitlementContext,
  type EntitlementRecord,
  type EntitlementRepo,
} from './authz.entitlement.handler.js';

interface MemoryRepo extends EntitlementRepo {
  records: Map<string, EntitlementRecord>;
  audits: AuditLogEntry[];
}

function createMemoryRepo(): MemoryRepo {
  const records = new Map<string, EntitlementRecord>();
  const audits: AuditLogEntry[] = [];
  return {
    records,
    audits,
    async listByTenant(tenantId: string): Promise<EntitlementRecord[]> {
      return Array.from(records.values()).filter((r) => r.tenantId === tenantId);
    },
    async upsert(record: EntitlementRecord): Promise<EntitlementRecord> {
      records.set(`${record.tenantId}::${record.module}`, record);
      return record;
    },
    async appendAudit(entry: AuditLogEntry): Promise<void> {
      audits.push(entry);
    },
  };
}

const fixedNow = new Date('2024-06-01T00:00:00.000Z');
const adminCtx: EntitlementContext = {
  tenantId: 'tenant-1',
  actorId: 'actor-1',
  roles: ['admin'],
};
const viewerCtx: EntitlementContext = {
  tenantId: 'tenant-1',
  actorId: 'actor-2',
  roles: ['viewer'],
};

function build() {
  const repo = createMemoryRepo();
  let seq = 0;
  const handler = createEntitlementHandler({
    repo,
    now: () => fixedNow,
    newId: () => `audit-${++seq}`,
  });
  return { repo, handler };
}

describe('authz.entitlement handler', () => {
  it('enables a module, lists it, and writes an audit log', async () => {
    const { repo, handler } = build();
    const enabled = await handler(adminCtx, {
      action: 'enable',
      module: 'billing',
      expiresAt: '2025-01-01T00:00:00.000Z',
    });
    expect(enabled.ok).toBe(true);
    expect(enabled.modules).toEqual(['billing']);
    expect(repo.audits).toHaveLength(1);
    expect(repo.audits[0]?.action).toBe('enable');
    expect(repo.audits[0]?.module).toBe('billing');

    const listed = await handler(viewerCtx, { action: 'list' });
    expect(listed.modules).toEqual(['billing']);
    expect(listed.entitlements).toHaveLength(1);
  });

  it('rejects malformed requests with typed error codes', async () => {
    const { handler } = build();
    await expect(
      handler(adminCtx, { action: 'enable' }),
    ).rejects.toMatchObject({ code: 'MODULE_REQUIRED' });
    await expect(
      handler(adminCtx, { action: 'enable', module: 'Bad Module!' }),
    ).rejects.toMatchObject({ code: 'MODULE_REQUIRED' });
    await expect(
      handler(adminCtx, { action: 'enable', module: 'billing', expiresAt: 'not-a-date' }),
    ).rejects.toMatchObject({ code: 'INVALID_EXPIRES_AT' });
    await expect(
      handler(adminCtx, { action: 'nope' as unknown as 'list' }),
    ).rejects.toBeInstanceOf(EntitlementError);
  });

  it('is idempotent on repeated enable and disable submissions', async () => {
    const { repo, handler } = build();
    await handler(adminCtx, { action: 'enable', module: 'billing' });
    const second = await handler(adminCtx, { action: 'enable', module: 'billing' });
    expect(second.modules).toEqual(['billing']);
    expect(repo.records.size).toBe(1);
    expect(repo.audits).toHaveLength(2);

    const disabled = await handler(adminCtx, { action: 'disable', module: 'billing' });
    expect(disabled.modules).toEqual([]);
    const disabledAgain = await handler(adminCtx, { action: 'disable', module: 'billing' });
    expect(disabledAgain.modules).toEqual([]);
    expect(repo.records.size).toBe(1);
    expect(repo.audits).toHaveLength(4);
  });

  it('forbids writes for actors without a write role', async () => {
    const { repo, handler } = build();
    await expect(
      handler(viewerCtx, { action: 'enable', module: 'billing' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(repo.audits).toHaveLength(0);
  });
});
