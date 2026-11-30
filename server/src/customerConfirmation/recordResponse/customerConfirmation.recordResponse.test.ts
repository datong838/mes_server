import { describe, expect, it } from 'vitest';
import {
  handler,
  recordResponse,
  RecordResponseError,
  type ConfirmationRepo,
  type RecordResponseRecord,
} from './customerConfirmation.recordResponse.handler.js';

interface FakeRepo extends ConfirmationRepo {
  records: RecordResponseRecord[];
}

function makeRepo(
  confirmations: Array<{ id: string; customerId: string }> = [
    { id: 'conf-1', customerId: 'cust-1' },
  ],
): FakeRepo {
  const records: RecordResponseRecord[] = [];
  return {
    records,
    async findConfirmation(confirmationId: string) {
      return confirmations.find((c) => c.id === confirmationId) ?? null;
    },
    async findByIdempotencyKey(idempotencyKey: string) {
      return records.find((r) => r.idempotencyKey === idempotencyKey) ?? null;
    },
    async insertResponse(record: RecordResponseRecord) {
      records.push(record);
      return record;
    },
  };
}

const fixedClock = { now: () => new Date('2024-05-01T10:00:00.000Z') };
let seq = 0;
const fixedIds = { next: () => `id-${++seq}` };

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    confirmationId: 'conf-1',
    customerId: 'cust-1',
    response: 'CONFIRMED',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('customerConfirmation.recordResponse', () => {
  it('records a valid response (happy path)', async () => {
    const repo = makeRepo();
    const result = await recordResponse(validPayload(), {
      repo,
      clock: fixedClock,
      idGenerator: fixedIds,
    });

    expect(result.idempotentReplay).toBe(false);
    expect(result.record.confirmationId).toBe('conf-1');
    expect(result.record.response).toBe('CONFIRMED');
    expect(result.record.respondedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(repo.records).toHaveLength(1);
  });

  it('rejects invalid payloads with INVALID_ARGUMENT', async () => {
    const repo = makeRepo();
    await expect(
      recordResponse(validPayload({ response: 'MAYBE' }), { repo }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      recordResponse(validPayload({ confirmationId: '' }), { repo }),
    ).rejects.toBeInstanceOf(RecordResponseError);

    await expect(
      recordResponse(validPayload({ respondedAt: 'not-a-date' }), { repo }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    expect(repo.records).toHaveLength(0);
  });

  it('is idempotent on duplicate submission', async () => {
    const repo = makeRepo();
    const deps = { repo, clock: fixedClock, idGenerator: fixedIds };

    const first = await recordResponse(validPayload(), deps);
    const second = await recordResponse(validPayload(), deps);

    expect(first.idempotentReplay).toBe(false);
    expect(second.idempotentReplay).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(repo.records).toHaveLength(1);
  });

  it('returns 404 for unknown confirmation and 409 for idempotency conflict', async () => {
    const repo = makeRepo();
    const deps = { repo, clock: fixedClock, idGenerator: fixedIds };

    const notFound = await handler(validPayload({ confirmationId: 'missing' }), deps);
    expect(notFound.status).toBe(404);
    expect(notFound.body.code).toBe('CONFIRMATION_NOT_FOUND');

    await handler(validPayload(), deps);
    const conflict = await handler(validPayload({ response: 'DECLINED' }), deps);
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
