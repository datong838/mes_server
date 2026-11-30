import { describe, it, expect, beforeEach } from 'vitest';
import {
  closeImprovement,
  createInMemoryDeps,
  type ImprovementCloseDeps,
  type ImprovementRecord,
} from './improvement.close.handler.js';

const seed: ImprovementRecord[] = [
  {
    improvementId: 'imp-001',
    status: 'open',
    closedBy: null,
    closeReason: null,
    closedAt: null,
  },
  {
    improvementId: 'imp-002',
    status: 'closed',
    closedBy: 'user-a',
    closeReason: 'done earlier',
    closedAt: '2024-01-01T00:00:00.000Z',
  },
];

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    improvementId: 'imp-001',
    closedBy: 'user-b',
    closeReason: 'resolved by new process',
    idempotencyKey: 'idem-key-1',
    ...overrides,
  };
}

describe('improvement.close handler', () => {
  let deps: ImprovementCloseDeps;

  beforeEach(() => {
    deps = createInMemoryDeps(seed);
  });

  it('closes an open improvement successfully', async () => {
    const result = await closeImprovement(deps, validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.improvementId).toBe('imp-001');
    expect(result.value.status).toBe('closed');
    expect(result.value.closedBy).toBe('user-b');
    expect(result.value.closeReason).toBe('resolved by new process');
    expect(result.value.replayed).toBe(false);
    expect(typeof result.value.closedAt).toBe('string');
  });

  it('rejects invalid arguments', async () => {
    const missing = await closeImprovement(deps, { improvementId: 'imp-001' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const blank = await closeImprovement(deps, validRequest({ closedBy: '   ' }));
    expect(blank.ok).toBe(false);
    if (blank.ok) return;
    expect(blank.error.code).toBe('INVALID_ARGUMENT');
    expect(blank.error.details?.field).toBe('closedBy');

    const notObject = await closeImprovement(deps, null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission with same key', async () => {
    const first = await closeImprovement(deps, validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await closeImprovement(deps, validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.replayed).toBe(true);
    expect(second.value.closedAt).toBe(first.value.closedAt);
    expect(second.value.improvementId).toBe(first.value.improvementId);
  });

  it('returns NOT_FOUND for unknown improvement', async () => {
    const result = await closeImprovement(
      deps,
      validRequest({ improvementId: 'imp-unknown' }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('returns ALREADY_CLOSED for already closed improvement', async () => {
    const result = await closeImprovement(
      deps,
      validRequest({ improvementId: 'imp-002', idempotencyKey: 'idem-key-2' }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ALREADY_CLOSED');
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused with different payload', async () => {
    const first = await closeImprovement(deps, validRequest());
    expect(first.ok).toBe(true);

    const conflict = await closeImprovement(
      deps,
      validRequest({ closeReason: 'a different reason' }),
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
