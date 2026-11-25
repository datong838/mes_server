import { describe, expect, it } from 'vitest';
import { validateAgainstSchema, type JsonSchema } from './validate.js';
import { completeReceipt, createReceipt, hashPayload, verifyReceipt } from './receipt.js';
import { IdempotencyService } from './idempotency.js';
import { InMemoryOutboxStore, OutboxService } from './outbox.js';

describe('validate', () => {
  const schema: JsonSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      code: { type: 'string', minLength: 2 },
      qty: { type: 'integer', minimum: 1 },
    },
    required: ['code', 'qty'],
  };

  it('accepts a valid payload', () => {
    const result = validateAgainstSchema(schema, { code: 'AB', qty: 2 });
    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it('rejects missing and extra properties', () => {
    const result = validateAgainstSchema(schema, { code: 'A', extra: true });
    const codes = result.issues.map((issue) => issue.code);
    expect(result.valid).toBe(false);
    expect(codes).toContain('STRING_MIN_LENGTH');
    expect(codes).toContain('REQUIRED_PROPERTY_MISSING');
    expect(codes).toContain('ADDITIONAL_PROPERTY_NOT_ALLOWED');
  });

  it('returns the same result for repeated validation', () => {
    const payload = { code: 'AB', qty: 2 };
    const first = validateAgainstSchema(schema, payload);
    const second = validateAgainstSchema(schema, payload);
    expect(second).toEqual(first);
  });
});

describe('receipt', () => {
  it('creates, completes and verifies a receipt', () => {
    const receipt = createReceipt({
      apiId: 'uom.createDraft',
      idempotencyKey: 'key-1',
      requestHash: hashPayload({ a: 1 }),
      now: new Date('2024-01-01T00:00:00.000Z'),
    });
    const completed = completeReceipt(receipt, { ok: true }, new Date('2024-01-01T00:00:01.000Z'));
    expect(completed.status).toBe('completed');
    expect(verifyReceipt(completed, { apiId: 'uom.createDraft', idempotencyKey: 'key-1' })).toBe(true);
    expect(verifyReceipt(completed, { requestHash: 'wrong' })).toBe(false);
  });

  it('rejects an empty apiId', () => {
    expect(() => createReceipt({ apiId: '', idempotencyKey: 'key-1', requestHash: 'hash' })).toThrow();
  });

  it('is deterministic when the same explicit receipt id and time are supplied', () => {
    const input = {
      apiId: 'uom.createDraft',
      idempotencyKey: 'key-1',
      requestHash: 'hash',
      receiptId: 'receipt-1',
      now: new Date('2024-01-01T00:00:00.000Z'),
    };
    const first = createReceipt(input);
    const second = createReceipt(input);
    expect(second).toEqual(first);
  });
});

describe('idempotency', () => {
  it('creates a record and replays a completed response', async () => {
    const service = new IdempotencyService({ now: () => new Date('2024-01-01T00:00:00.000Z'), ttlMs: 60_000 });
    const first = await service.begin({ apiId: 'uom.createDraft', idempotencyKey: 'key-1', requestHash: 'hash-1' });
    expect(first.kind).toBe('new');
    if (first.kind !== 'new') throw new Error('expected new');
    await service.complete(first.record, { ok: true }, 'receipt-1');
    const replay = await service.begin({ apiId: 'uom.createDraft', idempotencyKey: 'key-1', requestHash: 'hash-1' });
    expect(replay.kind).toBe('replay');
    if (replay.kind !== 'replay') throw new Error('expected replay');
    expect(replay.record.result).toEqual({ ok: true });
  });

  it('rejects invalid input', async () => {
    const service = new IdempotencyService();
    await expect(service.begin({ apiId: 'uom.createDraft', idempotencyKey: '', requestHash: 'hash-1' })).rejects.toThrow();
  });

  it('reports a conflict for a reused key with a different payload hash', async () => {
    const service = new IdempotencyService();
    const first = await service.begin({ apiId: 'uom.createDraft', idempotencyKey: 'key-1', requestHash: 'hash-1' });
    expect(first.kind).toBe('new');
    const conflict = await service.begin({ apiId: 'uom.createDraft', idempotencyKey: 'key-1', requestHash: 'hash-2' });
    expect(conflict.kind).toBe('conflict');
  });
});

describe('outbox', () => {
  it('enqueues, claims and publishes an event', async () => {
    const store = new InMemoryOutboxStore();
    const service = new OutboxService({ store, now: () => new Date('2024-01-01T00:00:00.000Z'), retryDelayMs: 1000, maxAttempts: 2 });
    const event = await service.enqueue({ aggregateType: 'uom', aggregateId: '1', eventType: 'created', payload: { code: 'KG' }, idempotencyKey: 'event-1' });
    expect(event.status).toBe('pending');
    const claimed = await service.claimReady(10);
    expect(claimed).toHaveLength(1);
    if (claimed[0] === undefined) throw new Error('expected claimed event');
    const published = await service.markPublished(claimed[0]);
    expect(published.status).toBe('published');
    const stored = await store.get(event.id);
    expect(stored?.status).toBe('published');
  });

  it('rejects an empty aggregate id', async () => {
    const service = new OutboxService();
    await expect(service.enqueue({ aggregateType: 'uom', aggregateId: '', eventType: 'created', payload: {} })).rejects.toThrow();
  });

  it('is idempotent for repeated enqueue with the same key', async () => {
    const store = new InMemoryOutboxStore();
    const service = new OutboxService({ store });
    const input = { aggregateType: 'uom', aggregateId: '1', eventType: 'created', payload: { code: 'KG' }, idempotencyKey: 'event-1' };
    const first = await service.enqueue(input);
    const second = await service.enqueue(input);
    expect(second.id).toBe(first.id);
    expect(await store.all()).toHaveLength(1);
  });
});
