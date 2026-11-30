import { describe, expect, it } from 'vitest';
import {
  InMemoryInvoiceRepo,
  InvoiceRegisterIssuedHandler,
  type RegisterIssuedRequest,
} from './invoice.registerIssued.handler.js';

function makeHandler(): InvoiceRegisterIssuedHandler {
  let seq = 0;
  return new InvoiceRegisterIssuedHandler({
    repo: new InMemoryInvoiceRepo(),
    now: () => new Date('2024-05-01T00:00:00.000Z'),
    newId: () => `inv-${++seq}`,
  });
}

function validRequest(overrides: Partial<RegisterIssuedRequest> = {}): RegisterIssuedRequest {
  return {
    tenantId: 'tenant-1',
    invoiceNo: 'INV-2024-0001',
    orderId: 'order-1',
    amountCents: 12345,
    currency: 'CNY',
    issuedAt: '2024-04-30T10:00:00.000Z',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('invoice.registerIssued handler', () => {
  it('registers a new issued invoice on the happy path', async () => {
    const handler = makeHandler();
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.invoiceId).toBe('inv-1');
    expect(result.value.status).toBe('ISSUED');
    expect(result.value.invoiceNo).toBe('INV-2024-0001');
    expect(result.value.amountCents).toBe(12345);
    expect(result.value.currency).toBe('CNY');
    expect(result.value.createdAt).toBe('2024-05-01T00:00:00.000Z');
    expect(result.value.idempotentReplay).toBe(false);
  });

  it('rejects invalid payloads with INVALID_ARGUMENT and field details', async () => {
    const handler = makeHandler();

    const badAmount = await handler.handle(validRequest({ amountCents: -5 }));
    expect(badAmount.ok).toBe(false);
    if (badAmount.ok) return;
    expect(badAmount.error.code).toBe('INVALID_ARGUMENT');
    expect(badAmount.error.details).toHaveProperty('amountCents');

    const badCurrency = await handler.handle(validRequest({ currency: 'cny' }));
    expect(badCurrency.ok).toBe(false);
    if (badCurrency.ok) return;
    expect(badCurrency.error.code).toBe('INVALID_ARGUMENT');
    expect(badCurrency.error.details).toHaveProperty('currency');

    const badDate = await handler.handle(validRequest({ issuedAt: 'not-a-date' }));
    expect(badDate.ok).toBe(false);
    if (badDate.ok) return;
    expect(badDate.error.code).toBe('INVALID_ARGUMENT');
    expect(badDate.error.details).toHaveProperty('issuedAt');

    const notObject = await handler.handle(null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key and payload', async () => {
    const handler = makeHandler();
    const first = await handler.handle(validRequest());
    const second = await handler.handle(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.invoiceId).toBe(first.value.invoiceId);
    expect(second.value.idempotentReplay).toBe(true);
    expect(first.value.idempotentReplay).toBe(false);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const handler = makeHandler();
    const first = await handler.handle(validRequest());
    expect(first.ok).toBe(true);

    const conflict = await handler.handle(validRequest({ amountCents: 99999 }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('rejects a duplicate invoiceNo under a different idempotency key', async () => {
    const handler = makeHandler();
    const first = await handler.handle(validRequest());
    expect(first.ok).toBe(true);

    const dup = await handler.handle(validRequest({ idempotencyKey: 'idem-2' }));
    expect(dup.ok).toBe(false);
    if (dup.ok) return;
    expect(dup.error.code).toBe('INVOICE_NO_CONFLICT');
  });
});
