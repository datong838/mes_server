import { describe, expect, it } from 'vitest';
import {
  InMemoryReturnRepo,
  resolveReturnQuality,
  type ReturnRecord,
} from './auxMaterial.resolveReturnQuality.handler.js';

function seedPending(returnId = 'RET-001'): ReturnRecord {
  return {
    returnId,
    status: 'PENDING',
    qualityGrade: null,
    resolvedAt: null,
    idempotencyKey: null,
  };
}

const fixedNow = () => new Date('2024-05-01T10:00:00.000Z');

describe('auxMaterial.resolveReturnQuality', () => {
  it('resolves a pending return with ACCEPT and grade', async () => {
    const repo = new InMemoryReturnRepo([seedPending()]);
    const result = await resolveReturnQuality(
      {
        returnId: 'RET-001',
        resolution: 'ACCEPT',
        qualityGrade: 'B',
        operatorId: 'OP-1',
        idempotencyKey: 'idem-1',
      },
      { repo, now: fixedNow },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('RESOLVED');
    expect(result.value.qualityGrade).toBe('B');
    expect(result.value.resolvedAt).toBe('2024-05-01T10:00:00.000Z');

    const stored = await repo.findById('RET-001');
    expect(stored?.status).toBe('RESOLVED');
    expect(stored?.idempotencyKey).toBe('idem-1');
  });

  it('rejects invalid input with INVALID_ARGUMENT', async () => {
    const repo = new InMemoryReturnRepo([seedPending()]);
    const result = await resolveReturnQuality(
      { returnId: 'RET-001', resolution: 'MAYBE', operatorId: 'OP-1', idempotencyKey: 'idem-1' },
      { repo, now: fixedNow },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submission with same key', async () => {
    const repo = new InMemoryReturnRepo([seedPending()]);
    const payload = {
      returnId: 'RET-001',
      resolution: 'REJECT' as const,
      operatorId: 'OP-1',
      idempotencyKey: 'idem-dup',
    };

    const first = await resolveReturnQuality(payload, { repo, now: fixedNow });
    const second = await resolveReturnQuality(payload, { repo, now: fixedNow });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.status).toBe('REJECTED');
    expect(second.value.resolvedAt).toBe(first.value.resolvedAt);
  });

  it('returns RETURN_NOT_FOUND for unknown return', async () => {
    const repo = new InMemoryReturnRepo();
    const result = await resolveReturnQuality(
      {
        returnId: 'RET-404',
        resolution: 'ACCEPT',
        qualityGrade: 'A',
        operatorId: 'OP-1',
        idempotencyKey: 'idem-x',
      },
      { repo, now: fixedNow },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('RETURN_NOT_FOUND');
  });
});
