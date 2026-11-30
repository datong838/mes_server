import { describe, expect, it } from 'vitest';
import {
  createInMemoryRepo,
  improvementCancelHandler,
  makeImprovementRecord,
  newIdempotencyKey,
  type CancelResponse,
  type HandlerResult,
  type ImprovementRecord,
} from './improvement.cancel.handler.js';

function seedRecord(overrides?: Partial<ImprovementRecord>): ImprovementRecord {
  return makeImprovementRecord({
    id: 'imp-1',
    tenantId: 'tenant-1',
    title: 'Reduce scrap rate',
    status: 'in_progress',
    version: 3,
    ...overrides,
  });
}

function expectOk(result: HandlerResult<CancelResponse>): CancelResponse {
  if (!result.ok) {
    throw new Error(`expected ok result, got error: ${result.error.code} ${result.error.message}`);
  }
  return result.data;
}

describe('improvement.cancel handler', () => {
  it('cancels an existing improvement (normal path)', async () => {
    const repo = createInMemoryRepo();
    const record = seedRecord();
    repo.store.records.set(`${record.tenantId}::${record.id}`, record);

    const result = await improvementCancelHandler(
      {
        improvementId: 'imp-1',
        tenantId: 'tenant-1',
        reason: 'duplicate of IMP-0',
        idempotencyKey: newIdempotencyKey(),
        expectedVersion: 3,
      },
      repo,
    );

    const data = expectOk(result);
    expect(data.improvementId).toBe('imp-1');
    expect(data.status).toBe('cancelled');
    expect(data.version).toBe(4);
    expect(data.cancelReason).toBe('duplicate of IMP-0');
    expect(data.idempotentReplay).toBe(false);
    expect(typeof data.cancelledAt).toBe('string');

    const stored = repo.store.records.get('tenant-1::imp-1');
    expect(stored?.status).toBe('cancelled');
    expect(stored?.version).toBe(4);
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const repo = createInMemoryRepo();

    const missingReason = await improvementCancelHandler(
      { improvementId: 'imp-1', tenantId: 'tenant-1', idempotencyKey: 'k1' },
      repo,
    );
    expect(missingReason.ok).toBe(false);
    if (!missingReason.ok) {
      expect(missingReason.error.code).toBe('INVALID_INPUT');
    }

    const badVersion = await improvementCancelHandler(
      {
        improvementId: 'imp-1',
        tenantId: 'tenant-1',
        reason: 'r',
        idempotencyKey: 'k2',
        expectedVersion: 0,
      },
      repo,
    );
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_INPUT');
    }

    const notObject = await improvementCancelHandler('nope', repo);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_INPUT');
    }
  });

  it('replays idempotently for the same idempotencyKey', async () => {
    const repo = createInMemoryRepo();
    const record = seedRecord();
    repo.store.records.set(`${record.tenantId}::${record.id}`, record);
    const key = newIdempotencyKey();
    const payload = {
      improvementId: 'imp-1',
      tenantId: 'tenant-1',
      reason: 'duplicate',
      idempotencyKey: key,
    };

    const first = expectOk(await improvementCancelHandler(payload, repo));
    expect(first.idempotentReplay).toBe(false);
    expect(first.version).toBe(4);

    const second = expectOk(await improvementCancelHandler(payload, repo));
    expect(second.idempotentReplay).toBe(true);
    expect(second.version).toBe(4);
    expect(second.cancelledAt).toBe(first.cancelledAt);
    expect(second.cancelReason).toBe(first.cancelReason);
  });

  it('returns NOT_FOUND for unknown improvement and VERSION_CONFLICT on stale version', async () => {
    const repo = createInMemoryRepo();

    const notFound = await improvementCancelHandler(
      {
        improvementId: 'missing',
        tenantId: 'tenant-1',
        reason: 'r',
        idempotencyKey: newIdempotencyKey(),
      },
      repo,
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    const record = seedRecord();
    repo.store.records.set(`${record.tenantId}::${record.id}`, record);
    const conflict = await improvementCancelHandler(
      {
        improvementId: 'imp-1',
        tenantId: 'tenant-1',
        reason: 'r',
        idempotencyKey: newIdempotencyKey(),
        expectedVersion: 1,
      },
      repo,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('VERSION_CONFLICT');
    }
  });
});
