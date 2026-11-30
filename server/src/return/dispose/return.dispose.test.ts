import { describe, expect, it } from 'vitest';
import {
  DisposeService,
  createDisposeHandler,
  validateDisposeRequest,
  type DisposeRecord,
  type ReturnRepo,
  type ReturnRecord,
} from './return.dispose.handler.js';

interface FakeRepoState {
  returns: Map<string, ReturnRecord>;
  disposes: Map<string, DisposeRecord>;
}

function createFakeRepo(): { repo: ReturnRepo; state: FakeRepoState } {
  const state: FakeRepoState = {
    returns: new Map<string, ReturnRecord>(),
    disposes: new Map<string, DisposeRecord>(),
  };

  const repo: ReturnRepo = {
    async findReturn(tenantId: string, returnId: string): Promise<ReturnRecord | null> {
      const record = state.returns.get(returnId);
      if (record === undefined || record.tenantId !== tenantId) {
        return null;
      }
      return record;
    },
    async findDisposeByIdempotencyKey(
      tenantId: string,
      idempotencyKey: string,
    ): Promise<DisposeRecord | null> {
      for (const record of state.disposes.values()) {
        if (record.tenantId === tenantId && record.idempotencyKey === idempotencyKey) {
          return record;
        }
      }
      return null;
    },
    async insertDispose(record: DisposeRecord): Promise<void> {
      state.disposes.set(record.disposeId, record);
    },
    async decrementReturnQuantity(
      tenantId: string,
      returnId: string,
      quantity: number,
    ): Promise<boolean> {
      const record = state.returns.get(returnId);
      if (record === undefined || record.tenantId !== tenantId) {
        return false;
      }
      if (record.status !== 'OPEN' || record.remainingQuantity < quantity) {
        return false;
      }
      record.remainingQuantity -= quantity;
      if (record.remainingQuantity === 0) {
        record.status = 'CLOSED';
      }
      return true;
    },
  };

  return { repo, state };
}

const TENANT = 'tenant-1';

function seedReturn(state: FakeRepoState, remaining = 10): void {
  state.returns.set('ret-1', {
    returnId: 'ret-1',
    tenantId: TENANT,
    remainingQuantity: remaining,
    status: 'OPEN',
  });
}

function validBody(): Record<string, unknown> {
  return {
    returnId: 'ret-1',
    reason: 'DAMAGED',
    quantity: 3,
    operatorId: 'op-1',
    idempotencyKey: 'idem-1',
    note: 'broken packaging',
  };
}

describe('validateDisposeRequest', () => {
  it('accepts a valid request', () => {
    const result = validateDisposeRequest(validBody());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.returnId).toBe('ret-1');
      expect(result.data.reason).toBe('DAMAGED');
      expect(result.data.quantity).toBe(3);
      expect(result.data.status).toBe('DISPOSED');
    }
  });

  it('rejects invalid input', () => {
    const notObject = validateDisposeRequest(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const badReason = validateDisposeRequest({ ...validBody(), reason: 'NOPE' });
    expect(badReason.ok).toBe(false);

    const badQuantity = validateDisposeRequest({ ...validBody(), quantity: 0 });
    expect(badQuantity.ok).toBe(false);

    const missingKey = validateDisposeRequest({ ...validBody(), idempotencyKey: '' });
    expect(missingKey.ok).toBe(false);
  });

  it('is deterministic for repeated identical input', () => {
    const first = validateDisposeRequest(validBody());
    const second = validateDisposeRequest(validBody());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.data.returnId).toBe(second.data.returnId);
      expect(first.data.quantity).toBe(second.data.quantity);
    }
  });
});

describe('DisposeService', () => {
  it('disposes a return successfully', async () => {
    const { repo, state } = createFakeRepo();
    seedReturn(state);
    const service = new DisposeService({
      repo,
      now: () => new Date('2024-01-01T00:00:00.000Z'),
      newId: () => 'disp-1',
    });

    const result = await service.dispose(TENANT, {
      returnId: 'ret-1',
      reason: 'DAMAGED',
      quantity: 3,
      operatorId: 'op-1',
      idempotencyKey: 'idem-1',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.disposeId).toBe('disp-1');
      expect(result.data.status).toBe('DISPOSED');
      expect(result.data.disposedAt).toBe('2024-01-01T00:00:00.000Z');
    }
    expect(state.returns.get('ret-1')?.remainingQuantity).toBe(7);
  });

  it('rejects quantity exceeding remaining', async () => {
    const { repo, state } = createFakeRepo();
    seedReturn(state, 2);
    const service = new DisposeService({ repo });

    const result = await service.dispose(TENANT, {
      returnId: 'ret-1',
      reason: 'EXPIRED',
      quantity: 5,
      operatorId: 'op-1',
      idempotencyKey: 'idem-2',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('QUANTITY_EXCEEDED');
    }
  });

  it('returns the same dispose on duplicate idempotency key', async () => {
    const { repo, state } = createFakeRepo();
    seedReturn(state);
    let counter = 0;
    const service = new DisposeService({
      repo,
      newId: () => {
        counter += 1;
        return `disp-${counter}`;
      },
    });

    const request = {
      returnId: 'ret-1',
      reason: 'DAMAGED' as const,
      quantity: 2,
      operatorId: 'op-1',
      idempotencyKey: 'idem-dup',
    };

    const first = await service.dispose(TENANT, request);
    const second = await service.dispose(TENANT, request);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.disposeId).toBe(first.data.disposeId);
    }
    expect(state.disposes.size).toBe(1);
    expect(state.returns.get('ret-1')?.remainingQuantity).toBe(8);
  });
});

describe('createDisposeHandler', () => {
  it('handles a valid request end to end', async () => {
    const { repo, state } = createFakeRepo();
    seedReturn(state);
    const handler = createDisposeHandler({
      repo,
      now: () => new Date('2024-02-02T00:00:00.000Z'),
      newId: () => 'disp-9',
    });

    const result = await handler({ tenantId: TENANT }, validBody());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.disposeId).toBe('disp-9');
      expect(result.data.returnId).toBe('ret-1');
    }
  });

  it('rejects invalid input with INVALID_ARGUMENT', async () => {
    const { repo } = createFakeRepo();
    const handler = createDisposeHandler({ repo });

    const result = await handler({ tenantId: TENANT }, { returnId: 'ret-1' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
    }

    const noTenant = await handler({ tenantId: '' }, validBody());
    expect(noTenant.ok).toBe(false);
    if (!noTenant.ok) {
      expect(noTenant.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission', async () => {
    const { repo, state } = createFakeRepo();
    seedReturn(state);
    const handler = createDisposeHandler({ repo, newId: () => 'disp-fixed' });

    const first = await handler({ tenantId: TENANT }, validBody());
    const second = await handler({ tenantId: TENANT }, validBody());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.disposeId).toBe(first.data.disposeId);
    }
    expect(state.disposes.size).toBe(1);
  });
});
