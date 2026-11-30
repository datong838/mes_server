import { describe, expect, it, beforeEach } from 'vitest';
import handler, {
  seedDraft,
  type ApplyExpenseResponse,
  type ErrorResponse,
  type HandlerResponse,
} from './transport.freight.applyExpense.handler.js';

function isErrorResponse(resp: HandlerResponse): resp is ErrorResponse {
  return (resp as { ok?: unknown }).ok === false;
}

function isApplyExpenseResponse(resp: HandlerResponse): resp is ApplyExpenseResponse {
  return !isErrorResponse(resp);
}

function uniqueKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

describe('transport.freight.applyExpense handler', () => {
  beforeEach(() => {
    seedDraft('draft-ok', 'draft');
  });

  it('applies expense items to a draft and returns an applied receipt', () => {
    const draftId = `draft-${Math.random().toString(36).slice(2)}`;
    seedDraft(draftId, 'draft');
    const idempotencyKey = uniqueKey('idem');

    const resp = handler({
      body: {
        draftId,
        idempotencyKey,
        expenseItems: [
          { category: 'fuel', amount: 120.5, currency: 'CNY' },
          { category: 'toll', amount: 30, currency: 'CNY' },
        ],
        remark: 'first apply',
      },
    });

    expect(isApplyExpenseResponse(resp)).toBe(true);
    if (!isApplyExpenseResponse(resp)) {
      return;
    }
    expect(resp.resultKind).toBe('applied');
    expect(resp.draftId).toBe(draftId);
    expect(resp.idempotencyKey).toBe(idempotencyKey);
    expect(resp.totalAmount).toBe(150.5);
    expect(resp.currency).toBe('CNY');
    expect(typeof resp.receiptId).toBe('string');
    expect(resp.receiptId.length).toBeGreaterThan(0);
    expect(typeof resp.appliedAt).toBe('string');
  });

  it('rejects invalid parameters with a structured error code', () => {
    const missingDraft = handler({
      body: {
        idempotencyKey: uniqueKey('idem'),
        expenseItems: [{ category: 'fuel', amount: 10, currency: 'CNY' }],
      },
    });
    expect(isErrorResponse(missingDraft)).toBe(true);
    if (isErrorResponse(missingDraft)) {
      expect(missingDraft.code).toBe('INVALID_DRAFT_ID');
    }

    const badItems = handler({
      body: {
        draftId: 'draft-ok',
        idempotencyKey: uniqueKey('idem'),
        expenseItems: [{ category: 'fuel', amount: -5, currency: 'CNY' }],
      },
    });
    expect(isErrorResponse(badItems)).toBe(true);
    if (isErrorResponse(badItems)) {
      expect(badItems.code).toBe('INVALID_EXPENSE_ITEM');
    }

    const emptyItems = handler({
      body: {
        draftId: 'draft-ok',
        idempotencyKey: uniqueKey('idem'),
        expenseItems: [],
      },
    });
    expect(isErrorResponse(emptyItems)).toBe(true);
    if (isErrorResponse(emptyItems)) {
      expect(emptyItems.code).toBe('EMPTY_EXPENSE_ITEMS');
    }

    const notObject = handler({ body: 'not-an-object' });
    expect(isErrorResponse(notObject)).toBe(true);
    if (isErrorResponse(notObject)) {
      expect(notObject.code).toBe('INVALID_BODY');
    }
  });

  it('is idempotent for repeated submissions with the same idempotencyKey', () => {
    const draftId = `draft-${Math.random().toString(36).slice(2)}`;
    seedDraft(draftId, 'draft');
    const idempotencyKey = uniqueKey('idem');
    const body = {
      draftId,
      idempotencyKey,
      expenseItems: [{ category: 'fuel', amount: 88.8, currency: 'CNY' }],
    };

    const first = handler({ body });
    expect(isApplyExpenseResponse(first)).toBe(true);
    if (!isApplyExpenseResponse(first)) {
      return;
    }
    expect(first.resultKind).toBe('applied');

    const second = handler({ body });
    expect(isApplyExpenseResponse(second)).toBe(true);
    if (!isApplyExpenseResponse(second)) {
      return;
    }
    expect(second.resultKind).toBe('duplicate');
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.totalAmount).toBe(first.totalAmount);
    expect(second.appliedAt).toBe(first.appliedAt);
  });

  it('rejects applying to an unknown draft', () => {
    const resp = handler({
      body: {
        draftId: 'draft-does-not-exist',
        idempotencyKey: uniqueKey('idem'),
        expenseItems: [{ category: 'fuel', amount: 10, currency: 'CNY' }],
      },
    });
    expect(isErrorResponse(resp)).toBe(true);
    if (isErrorResponse(resp)) {
      expect(resp.code).toBe('DRAFT_NOT_FOUND');
    }
  });
});
