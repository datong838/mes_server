import { describe, it, expect, beforeEach } from 'vitest';
import {
  reverseAcceptance,
  type AcceptanceRecord,
  type HandlerDeps,
  type QuoteRepo,
  type ReversalRecord,
} from './quote.reverseAcceptance.handler.js';

class InMemoryRepo implements QuoteRepo {
  acceptances = new Map<string, AcceptanceRecord>();
  reversals = new Map<string, ReversalRecord>();

  private key(quoteId: string, acceptanceId: string): string {
    return `${quoteId}::${acceptanceId}`;
  }

  seedAcceptance(record: AcceptanceRecord): void {
    this.acceptances.set(this.key(record.quoteId, record.acceptanceId), { ...record });
  }

  async findAcceptance(quoteId: string, acceptanceId: string): Promise<AcceptanceRecord | null> {
    const found = this.acceptances.get(this.key(quoteId, acceptanceId));
    return found ? { ...found } : null;
  }

  async findReversalByIdempotencyKey(idempotencyKey: string): Promise<ReversalRecord | null> {
    const found = this.reversals.get(idempotencyKey);
    return found ? { ...found } : null;
  }

  async markAcceptanceReversed(
    quoteId: string,
    acceptanceId: string,
    reversalId: string,
    reversedAt: string,
  ): Promise<void> {
    const k = this.key(quoteId, acceptanceId);
    const current = this.acceptances.get(k);
    if (!current) {
      throw new Error('acceptance vanished');
    }
    this.acceptances.set(k, { ...current, status: 'REVERSED', reversalId, reversedAt });
  }

  async insertReversal(record: ReversalRecord): Promise<void> {
    this.reversals.set(record.idempotencyKey, { ...record });
  }
}

function makeDeps(repo: InMemoryRepo): HandlerDeps {
  let counter = 0;
  return {
    repo,
    clock: { now: () => new Date('2024-05-01T10:00:00.000Z') },
    idGenerator: { next: () => `rev-${++counter}` },
  };
}

const validRequest = {
  quoteId: 'Q-1001',
  acceptanceId: 'ACC-2001',
  reason: 'customer cancelled order',
  operatorId: 'user-42',
  idempotencyKey: 'idem-abc-1',
};

describe('quote.reverseAcceptance', () => {
  let repo: InMemoryRepo;
  let deps: HandlerDeps;

  beforeEach(() => {
    repo = new InMemoryRepo();
    repo.seedAcceptance({ quoteId: 'Q-1001', acceptanceId: 'ACC-2001', status: 'ACCEPTED' });
    deps = makeDeps(repo);
  });

  it('reverses an accepted quote successfully', async () => {
    const result = await reverseAcceptance(validRequest, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('REVERSED');
    expect(result.data.quoteId).toBe('Q-1001');
    expect(result.data.acceptanceId).toBe('ACC-2001');
    expect(result.data.reversalId).toBe('rev-1');
    expect(result.data.reversedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(result.data.idempotentReplay).toBe(false);

    const stored = await repo.findAcceptance('Q-1001', 'ACC-2001');
    expect(stored?.status).toBe('REVERSED');
    expect(stored?.reversalId).toBe('rev-1');
  });

  it('rejects invalid payload with INVALID_ARGUMENT', async () => {
    const result = await reverseAcceptance(
      { ...validRequest, quoteId: '', reason: '' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details).toMatchObject({
      quoteId: expect.any(String),
      reason: expect.any(String),
    });
  });

  it('returns NOT_FOUND when acceptance does not exist', async () => {
    const result = await reverseAcceptance(
      { ...validRequest, acceptanceId: 'ACC-UNKNOWN' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('is idempotent on repeated submission with same idempotencyKey', async () => {
    const first = await reverseAcceptance(validRequest, deps);
    expect(first.ok).toBe(true);
    const second = await reverseAcceptance(validRequest, deps);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.reversalId).toBe(first.data.reversalId);
    expect(second.data.idempotentReplay).toBe(true);
    expect(repo.reversals.size).toBe(1);
  });

  it('rejects reuse of idempotencyKey for a different acceptance with CONFLICT', async () => {
    repo.seedAcceptance({ quoteId: 'Q-1001', acceptanceId: 'ACC-2002', status: 'ACCEPTED' });
    const first = await reverseAcceptance(validRequest, deps);
    expect(first.ok).toBe(true);
    const second = await reverseAcceptance(
      { ...validRequest, acceptanceId: 'ACC-2002' },
      deps,
    );
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe('CONFLICT');
  });
});
