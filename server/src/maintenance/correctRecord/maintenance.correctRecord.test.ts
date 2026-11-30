import { describe, expect, it } from 'vitest';
import {
  InMemoryCorrectRecordRepo,
  createCorrectRecordHandler,
  validateCorrectRecordRequest,
  type MaintenanceRecord,
} from './maintenance.correctRecord.handler.js';

function seedRecord(overrides: Partial<MaintenanceRecord> = {}): MaintenanceRecord {
  return {
    id: 'rec-1',
    tenantId: 'tenant-a',
    equipmentId: 'eq-1',
    status: 'OPEN',
    description: 'initial',
    correctedAt: null,
    version: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-a',
    recordId: 'rec-1',
    expectedVersion: 1,
    idempotencyKey: 'idem-1',
    description: 'corrected description',
    status: 'IN_PROGRESS',
    ...overrides,
  };
}

function setup(): {
  repo: InMemoryCorrectRecordRepo;
  handle: ReturnType<typeof createCorrectRecordHandler>;
} {
  const repo = new InMemoryCorrectRecordRepo();
  repo.seed(seedRecord());
  return { repo, handle: createCorrectRecordHandler({ repo }) };
}

describe('maintenance.correctRecord', () => {
  it('corrects a record on the happy path', async () => {
    const { handle } = setup();
    const result = await handle(baseRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.idempotentReplay).toBe(false);
    expect(result.value.record.description).toBe('corrected description');
    expect(result.value.record.status).toBe('IN_PROGRESS');
    expect(result.value.record.version).toBe(2);
    expect(result.value.record.correctedAt).not.toBeNull();
  });

  it('rejects invalid arguments', async () => {
    const { handle } = setup();
    const missing = await handle(baseRequest({ recordId: '' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handle(baseRequest({ expectedVersion: -1 }));
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const badStatus = await handle(baseRequest({ status: 'UNKNOWN' }));
    expect(badStatus.ok).toBe(false);
    if (!badStatus.ok) expect(badStatus.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handle('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission', async () => {
    const { handle } = setup();
    const first = await handle(baseRequest());
    expect(first.ok).toBe(true);
    const second = await handle(baseRequest());
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.record.version).toBe(first.value.record.version);
    expect(second.value.record.description).toBe(first.value.record.description);
  });

  it('detects idempotency key reuse with different payload', async () => {
    const { handle } = setup();
    const first = await handle(baseRequest());
    expect(first.ok).toBe(true);
    const conflict = await handle(baseRequest({ description: 'different' }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports version conflict and missing record', async () => {
    const { handle } = setup();
    const stale = await handle(baseRequest({ expectedVersion: 99 }));
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('VERSION_CONFLICT');

    const missing = await handle(baseRequest({ recordId: 'rec-x', idempotencyKey: 'idem-x' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('NOT_FOUND');
  });

  it('validates request shape directly', () => {
    const ok = validateCorrectRecordRequest(baseRequest());
    expect(ok.ok).toBe(true);
    const bad = validateCorrectRecordRequest({ tenantId: 'tenant-a' });
    expect(bad.ok).toBe(false);
  });
});
