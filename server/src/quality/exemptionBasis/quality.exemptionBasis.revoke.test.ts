import { describe, expect, it } from 'vitest';
import {
  createRevokeHandler,
  validateRevokeRequest,
  type ExemptionBasisRecord,
  type ExemptionBasisRepo,
  type ReceiptRepo,
  type RevokeExemptionBasisResponse,
} from './quality.exemptionBasis.revoke.handler.js';

function createInMemoryRepos(seed: ExemptionBasisRecord[]) {
  const records = new Map<string, ExemptionBasisRecord>();
  for (const r of seed) {
    records.set(r.id, { ...r });
  }
  const receipts = new Map<string, RevokeExemptionBasisResponse>();

  const exemptionBasisRepo: ExemptionBasisRepo = {
    async findById(id) {
      const found = records.get(id);
      return found ? { ...found } : null;
    },
    async markRevoked(id, reason, revokedAt) {
      const found = records.get(id);
      if (!found) {
        throw new Error(`record ${id} vanished`);
      }
      const updated: ExemptionBasisRecord = {
        ...found,
        status: 'revoked',
        revokedAt,
        revokeReason: reason,
      };
      records.set(id, updated);
      return { ...updated };
    },
  };

  const receiptRepo: ReceiptRepo = {
    async findByIdempotencyKey(key) {
      return receipts.get(key) ?? null;
    },
    async save(key, receipt) {
      receipts.set(key, receipt);
    },
  };

  return { exemptionBasisRepo, receiptRepo, records, receipts };
}

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function buildHandler(seed: ExemptionBasisRecord[]) {
  const repos = createInMemoryRepos(seed);
  let counter = 0;
  const handler = createRevokeHandler({
    exemptionBasisRepo: repos.exemptionBasisRepo,
    receiptRepo: repos.receiptRepo,
    now: () => FIXED_NOW,
    newId: () => `id-${++counter}`,
  });
  return { handler, repos };
}

describe('quality.exemptionBasis.revoke', () => {
  it('revokes an active exemption basis (normal path)', async () => {
    const { handler, repos } = buildHandler([
      { id: 'eb-1', status: 'active', revokedAt: null, revokeReason: null },
    ]);

    const res = await handler({
      exemptionBasisId: 'eb-1',
      reason: 'customer withdrew request',
      idempotencyKey: 'key-1',
      operatorId: 'user-9',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('revoked');
    expect(res.data.exemptionBasisId).toBe('eb-1');
    expect(res.data.revokedAt).toBe(FIXED_NOW.toISOString());
    expect(res.data.idempotencyKey).toBe('key-1');
    expect(repos.records.get('eb-1')?.status).toBe('revoked');
    expect(repos.records.get('eb-1')?.revokeReason).toBe('customer withdrew request');
  });

  it('rejects invalid arguments', async () => {
    const { handler } = buildHandler([
      { id: 'eb-1', status: 'active', revokedAt: null, revokeReason: null },
    ]);

    const missingId = await handler({ reason: 'x' });
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) expect(missingId.error.code).toBe('INVALID_ARGUMENT');

    const emptyReason = await handler({ exemptionBasisId: 'eb-1', reason: '   ' });
    expect(emptyReason.ok).toBe(false);
    if (!emptyReason.ok) expect(emptyReason.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const direct = validateRevokeRequest({ exemptionBasisId: 'bad id!', reason: 'r' });
    expect(direct.ok).toBe(false);
  });

  it('is idempotent on repeated submission with same idempotency key', async () => {
    const { handler, repos } = buildHandler([
      { id: 'eb-1', status: 'active', revokedAt: null, revokeReason: null },
    ]);

    const first = await handler({
      exemptionBasisId: 'eb-1',
      reason: 'duplicate',
      idempotencyKey: 'same-key',
    });
    const second = await handler({
      exemptionBasisId: 'eb-1',
      reason: 'duplicate',
      idempotencyKey: 'same-key',
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.resultKind).toBe('revoked');
    expect(repos.receipts.size).toBe(1);
  });

  it('returns NOT_FOUND for unknown id and already_revoked for revoked record', async () => {
    const { handler } = buildHandler([
      { id: 'eb-2', status: 'revoked', revokedAt: '2024-01-01T00:00:00.000Z', revokeReason: 'old' },
    ]);

    const missing = await handler({ exemptionBasisId: 'eb-x', reason: 'r' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('NOT_FOUND');

    const already = await handler({ exemptionBasisId: 'eb-2', reason: 'r' });
    expect(already.ok).toBe(true);
    if (already.ok) {
      expect(already.data.resultKind).toBe('already_revoked');
      expect(already.data.revokedAt).toBe('2024-01-01T00:00:00.000Z');
    }
  });
});
