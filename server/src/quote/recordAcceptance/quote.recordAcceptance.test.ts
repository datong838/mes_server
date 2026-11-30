import { describe, it, expect, beforeEach } from 'vitest';
import {
  recordAcceptance,
  type AcceptanceRecordRow,
  type AcceptanceRepo,
  type QuoteRepo,
  type Clock,
  type IdGenerator,
} from './quote.recordAcceptance.handler.js';

class InMemoryAcceptanceRepo implements AcceptanceRepo {
  private rows = new Map<string, AcceptanceRecordRow>();
  public insertCalls = 0;

  async findByIdempotencyKey(key: string): Promise<AcceptanceRecordRow | null> {
    for (const row of this.rows.values()) {
      if (row.idempotency_key === key) return { ...row };
    }
    return null;
  }

  async insert(row: AcceptanceRecordRow): Promise<AcceptanceRecordRow> {
    this.insertCalls += 1;
    this.rows.set(row.acceptance_id, { ...row });
    return { ...row };
  }
}

class InMemoryQuoteRepo implements QuoteRepo {
  constructor(private known: Set<string>) {}
  async exists(quoteId: string): Promise<boolean> {
    return this.known.has(quoteId);
  }
}

const fixedClock: Clock = { now: () => new Date('2024-05-01T10:00:00.000Z') };
let seq = 0;
const fixedIdGen: IdGenerator = { next: () => `acc-${++seq}` };

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    quoteId: 'Q-1001',
    acceptanceNo: 'ACC-0001',
    acceptedBy: 'user-42',
    acceptedAt: '2024-05-01T09:30:00Z',
    acceptedAmount: 1234.56,
    currency: 'USD',
    remark: 'accepted in full',
    idempotencyKey: 'idem-abc-1',
    ...overrides,
  };
}

describe('quote.recordAcceptance', () => {
  let acceptanceRepo: InMemoryAcceptanceRepo;
  let quoteRepo: InMemoryQuoteRepo;

  beforeEach(() => {
    seq = 0;
    acceptanceRepo = new InMemoryAcceptanceRepo();
    quoteRepo = new InMemoryQuoteRepo(new Set(['Q-1001']));
  });

  it('records acceptance on the happy path', async () => {
    const res = await recordAcceptance(
      { acceptanceRepo, quoteRepo, clock: fixedClock, idGen: fixedIdGen },
      validPayload(),
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.quoteId).toBe('Q-1001');
    expect(res.data.acceptanceNo).toBe('ACC-0001');
    expect(res.data.status).toBe('RECORDED');
    expect(res.data.acceptedAmount).toBe(1234.56);
    expect(res.data.currency).toBe('USD');
    expect(res.data.createdAt).toBe('2024-05-01T10:00:00.000Z');
    expect(acceptanceRepo.insertCalls).toBe(1);
  });

  it('rejects invalid payload with INVALID_ARGUMENT and field details', async () => {
    const res = await recordAcceptance(
      { acceptanceRepo, quoteRepo, clock: fixedClock, idGen: fixedIdGen },
      validPayload({ acceptedAmount: -5, currency: 'usd', acceptedAt: 'not-a-date' }),
    );

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
    expect(res.error.details).toBeDefined();
    const details = res.error.details as Record<string, string>;
    expect(details.acceptedAmount).toBeDefined();
    expect(details.currency).toBeDefined();
    expect(details.acceptedAt).toBeDefined();
    expect(acceptanceRepo.insertCalls).toBe(0);
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const deps = { acceptanceRepo, quoteRepo, clock: fixedClock, idGen: fixedIdGen };
    const first = await recordAcceptance(deps, validPayload());
    const second = await recordAcceptance(deps, validPayload());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.acceptanceId).toBe(first.data.acceptanceId);
    expect(acceptanceRepo.insertCalls).toBe(1);
  });

  it('returns NOT_FOUND when quote does not exist', async () => {
    const res = await recordAcceptance(
      { acceptanceRepo, quoteRepo, clock: fixedClock, idGen: fixedIdGen },
      validPayload({ quoteId: 'Q-UNKNOWN' }),
    );

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('NOT_FOUND');
    expect(acceptanceRepo.insertCalls).toBe(0);
  });

  it('returns CONFLICT when idempotency key reused for a different quote', async () => {
    const deps = { acceptanceRepo, quoteRepo, clock: fixedClock, idGen: fixedIdGen };
    const first = await recordAcceptance(deps, validPayload());
    expect(first.ok).toBe(true);

    const conflict = await recordAcceptance(deps, validPayload({ quoteId: 'Q-2002' }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('CONFLICT');
  });
});
