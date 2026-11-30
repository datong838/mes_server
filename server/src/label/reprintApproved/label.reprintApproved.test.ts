import { describe, expect, it } from 'vitest';
import {
  createDefaultDeps,
  reprintApproved,
  validateRequest,
  type HandlerDeps,
  type LabelRecord,
  type ReprintRecord,
} from './label.reprintApproved.handler.js';

interface Harness {
  deps: HandlerDeps;
  labels: Map<string, LabelRecord>;
  reprints: Map<string, ReprintRecord>;
}

function makeHarness(): Harness {
  const labels = new Map<string, LabelRecord>();
  const reprints = new Map<string, ReprintRecord>();
  let seq = 0;
  const deps: HandlerDeps = {
    labelRepo: {
      async findById(labelId: string): Promise<LabelRecord | null> {
        return labels.get(labelId) ?? null;
      },
    },
    reprintRepo: {
      async findByIdempotencyKey(key: string): Promise<ReprintRecord | null> {
        return reprints.get(key) ?? null;
      },
      async insert(record: ReprintRecord): Promise<void> {
        reprints.set(record.idempotencyKey, record);
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: {
      next: () => {
        seq += 1;
        return `reprint-${seq}`;
      },
    },
  };
  return { deps, labels, reprints };
}

const validBody = {
  labelId: 'LBL-1',
  operatorId: 'OP-1',
  reason: 'printer jam',
  idempotencyKey: 'idem-1',
  copies: 2,
};

describe('label.reprintApproved handler', () => {
  it('approves a reprint for a printed label (happy path)', async () => {
    const h = makeHarness();
    h.labels.set('LBL-1', { labelId: 'LBL-1', status: 'PRINTED', tenantId: 'T-1' });

    const result = await reprintApproved(validBody, h.deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('APPROVED');
    expect(result.value.labelId).toBe('LBL-1');
    expect(result.value.copies).toBe(2);
    expect(result.value.idempotentReplay).toBe(false);
    expect(result.value.reprintId).toBe('reprint-1');
    expect(h.reprints.size).toBe(1);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const h = makeHarness();
    h.labels.set('LBL-1', { labelId: 'LBL-1', status: 'PRINTED', tenantId: 'T-1' });

    const missingKey = await reprintApproved(
      { labelId: 'LBL-1', operatorId: 'OP-1', reason: 'x' },
      h.deps,
    );
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.error.code).toBe('INVALID_ARGUMENT');

    const badCopies = await reprintApproved({ ...validBody, copies: 0 }, h.deps);
    expect(badCopies.ok).toBe(false);
    if (!badCopies.ok) expect(badCopies.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await reprintApproved(null, h.deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    expect(h.reprints.size).toBe(0);
  });

  it('is idempotent on duplicate submission with same key', async () => {
    const h = makeHarness();
    h.labels.set('LBL-1', { labelId: 'LBL-1', status: 'PRINTED', tenantId: 'T-1' });

    const first = await reprintApproved(validBody, h.deps);
    const second = await reprintApproved(validBody, h.deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.reprintId).toBe(first.value.reprintId);
    expect(second.value.idempotentReplay).toBe(true);
    expect(h.reprints.size).toBe(1);
  });

  it('returns LABEL_NOT_FOUND for unknown label', async () => {
    const h = makeHarness();
    const result = await reprintApproved(validBody, h.deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('LABEL_NOT_FOUND');
  });

  it('returns LABEL_NOT_REPRINTABLE for voided label', async () => {
    const h = makeHarness();
    h.labels.set('LBL-1', { labelId: 'LBL-1', status: 'VOID', tenantId: 'T-1' });
    const result = await reprintApproved(validBody, h.deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('LABEL_NOT_REPRINTABLE');
  });

  it('validateRequest normalizes default copies to 1', () => {
    const v = validateRequest({
      labelId: 'LBL-1',
      operatorId: 'OP-1',
      reason: 'r',
      idempotencyKey: 'k',
    });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value.copies).toBe(1);
  });

  it('createDefaultDeps produces a usable dependency set', async () => {
    const deps = createDefaultDeps();
    const result = await reprintApproved(validBody, deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('LABEL_NOT_FOUND');
  });
});
