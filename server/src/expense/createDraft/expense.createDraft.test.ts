import { describe, expect, it } from 'vitest';
import {
  InMemoryExpenseDraftRepo,
  createExpenseCreateDraftHandler,
  validateCreateExpenseDraftRequest,
  type CreateExpenseDraftRequest,
} from './expense.createDraft.handler.js';

function validRequest(overrides: Partial<CreateExpenseDraftRequest> = {}): CreateExpenseDraftRequest {
  return {
    tenantId: 'tenant-1',
    employeeId: 'emp-1',
    requestId: 'req-1',
    title: 'Business trip',
    lines: [
      { categoryCode: 'TRAVEL', amountCents: 12000, currency: 'CNY', description: 'train' },
      { categoryCode: 'MEAL', amountCents: 3000, currency: 'CNY' },
    ],
    ...overrides,
  };
}

describe('expense.createDraft', () => {
  it('creates a draft on the happy path', async () => {
    const handler = createExpenseCreateDraftHandler();
    const result = await handler(validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.idempotentReplay).toBe(false);
    expect(result.value.draft.status).toBe('draft');
    expect(result.value.draft.totalAmountCents).toBe(15000);
    expect(result.value.draft.currency).toBe('CNY');
    expect(result.value.draft.lines).toHaveLength(2);
    expect(result.value.draft.lines[1]?.description).toBeNull();
  });

  it('rejects invalid parameters', async () => {
    const handler = createExpenseCreateDraftHandler();
    const missingTitle = await handler({ ...validRequest(), title: '' });
    expect(missingTitle.ok).toBe(false);
    if (!missingTitle.ok) {
      expect(missingTitle.error.code).toBe('MISSING_FIELD');
      expect(missingTitle.error.field).toBe('title');
    }

    const badAmount = await handler(
      validRequest({ lines: [{ categoryCode: 'TRAVEL', amountCents: -5, currency: 'CNY' }] }),
    );
    expect(badAmount.ok).toBe(false);
    if (!badAmount.ok) {
      expect(badAmount.error.code).toBe('INVALID_AMOUNT');
    }

    const emptyLines = await handler(validRequest({ lines: [] }));
    expect(emptyLines.ok).toBe(false);
    if (!emptyLines.ok) {
      expect(emptyLines.error.code).toBe('EMPTY_LINES');
    }

    const badCurrency = await handler(
      validRequest({ lines: [{ categoryCode: 'TRAVEL', amountCents: 100, currency: 'cny' }] }),
    );
    expect(badCurrency.ok).toBe(false);
    if (!badCurrency.ok) {
      expect(badCurrency.error.code).toBe('INVALID_CURRENCY');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same requestId', async () => {
    const repo = new InMemoryExpenseDraftRepo();
    const handler = createExpenseCreateDraftHandler({ repo });
    const first = await handler(validRequest());
    const second = await handler(validRequest());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.idempotentReplay).toBe(false);
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.draft.draftId).toBe(first.value.draft.draftId);
    expect(second.value.draft.totalAmountCents).toBe(first.value.draft.totalAmountCents);
  });

  it('validates request shape directly', () => {
    const ok = validateCreateExpenseDraftRequest(validRequest());
    expect(ok.ok).toBe(true);
    const bad = validateCreateExpenseDraftRequest({ tenantId: 't' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.code).toBe('MISSING_FIELD');
    }
  });
});
