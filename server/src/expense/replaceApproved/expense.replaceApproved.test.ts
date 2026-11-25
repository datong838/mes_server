import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ExpenseReplaceApprovedError,
  SCHEMA_VERSION,
  createReplaceApprovedHandler,
} from './expense.replaceApproved.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function documentRef(kind: string): Record<string, unknown> {
  return { documentId: randomUUID(), documentType: kind, documentVersion: '1' };
}

function validRequest(): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    expense: { expenseId: randomUUID(), state: 'approved' },
    lifecycleControl: { lifecycleControlId: randomUUID(), version: '1' },
    businessDate: '2025-01-15',
    effectiveAt: '2025-01-15T09:30:00Z',
    reason: 'replacement approved after correction',
    businessIntent: documentRef('business_intent'),
    sourceContext: documentRef('source_context'),
    currentExpenseAdmission: documentRef('expense_admission'),
    impactPlan: documentRef('impact_plan'),
    idempotencyKey: `idem-${randomUUID()}`,
    approval: documentRef('approval'),
    financialDisposition: {
      mode: 'retain_unchanged',
      originalFinancialDocument: documentRef('financial_document'),
      plan: { financialDocumentIds: [randomUUID()] },
      bankCommandAllowed: false,
    },
    allEconomicClaimsResolved: documentRef('economic_claims'),
    replacementDraft: { expenseId: randomUUID(), state: 'draft' },
    replacementDraftRevisionId: randomUUID(),
    replacementContentDigest: 'a'.repeat(64),
    conversionApproval: documentRef('conversion_approval'),
  };
}

function omit(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...source };
  delete copy[key];
  return copy;
}

function captureError(run: () => unknown): ExpenseReplaceApprovedError {
  try {
    run();
  } catch (error) {
    if (error instanceof ExpenseReplaceApprovedError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the handler to reject the payload');
}

describe('expense.replaceApproved', () => {
  it('commits the replacement and returns the frozen response shape', () => {
    const handler = createReplaceApprovedHandler();
    const request = validRequest();
    const disposition = request.financialDisposition as {
      plan: { financialDocumentIds: string[] };
    };

    const response = handler.replaceApproved(request);

    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.receiptId).toMatch(UUID_PATTERN);
    expect(response.businessIntent).toEqual(request.businessIntent);

    const expense = request.expense as { expenseId: string };
    const lifecycleControl = request.lifecycleControl as { lifecycleControlId: string };

    expect(response.result.expenseId).toBe(expense.expenseId);
    expect(response.result.lifecycleControlId).toBe(lifecycleControl.lifecycleControlId);
    expect(response.result.lifecycleEventId).toMatch(UUID_PATTERN);
    expect(response.result.replacementExpenseId).toMatch(UUID_PATTERN);
    expect(response.result.replacementConversionId).toMatch(UUID_PATTERN);
    expect(response.result.committedVersion).toBe('1');
    expect(response.result.financialDocumentIds).toEqual(
      disposition.plan.financialDocumentIds,
    );
    expect(response.result.physicalPaymentOrRefundSent).toBe(false);
    expect(response.result.secondCommandDispatched).toBe(false);
  });

  it('rejects malformed payloads with INVALID_ARGUMENT', () => {
    const valid = validRequest();
    const disposition = valid.financialDisposition as Record<string, unknown>;

    const invalidPayloads: Array<{ label: string; payload: unknown }> = [
      { label: 'non-object payload', payload: null },
      { label: 'missing reason', payload: omit(valid, 'reason') },
      { label: 'empty reason', payload: { ...valid, reason: '' } },
      { label: 'unknown top level field', payload: { ...valid, unexpected: true } },
      {
        label: 'effectiveAt without offset',
        payload: { ...valid, effectiveAt: '2025-01-15T09:30:00' },
      },
      { label: 'impossible businessDate', payload: { ...valid, businessDate: '2025-02-30' } },
      {
        label: 'malformed content digest',
        payload: { ...valid, replacementContentDigest: 'not-a-digest' },
      },
      {
        label: 'bank command requested',
        payload: {
          ...valid,
          financialDisposition: { ...disposition, bankCommandAllowed: true },
        },
      },
      {
        label: 'unknown disposition mode',
        payload: {
          ...valid,
          financialDisposition: { ...disposition, mode: 'wire_transfer' },
        },
      },
      { label: 'expense without uuid id', payload: { ...valid, expense: { state: 'approved' } } },
      {
        label: 'bad schemaVersion',
        payload: { ...valid, schemaVersion: 'u21-expense-lifecycle.design.0' },
      },
    ];

    for (const { label, payload } of invalidPayloads) {
      const handler = createReplaceApprovedHandler();
      const error = captureError(() => handler.replaceApproved(payload));
      expect(error.code, label).toBe('INVALID_ARGUMENT');
      expect(error.httpStatus, label).toBe(400);
    }
  });

  it('replays the stored receipt for a duplicate idempotencyKey without committing twice', () => {
    const handler = createReplaceApprovedHandler();
    const request = validRequest();

    const first = handler.replaceApproved(request);
    const second = handler.replaceApproved(request);

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.result.lifecycleEventId).toBe(first.result.lifecycleEventId);
    expect(second.result.replacementExpenseId).toBe(first.result.replacementExpenseId);
    expect(second.result.committedVersion).toBe('1');

    // replay must return a copy, never the stored record
    second.result.financialDocumentIds.push(randomUUID());
    const third = handler.replaceApproved(request);
    expect(third.result.financialDocumentIds).toEqual(first.result.financialDocumentIds);
  });

  it('rejects reuse of an idempotencyKey with a different payload', () => {
    const handler = createReplaceApprovedHandler();
    const request = validRequest();
    handler.replaceApproved(request);

    const conflicting = { ...request, reason: 'a completely different reason' };
    const error = captureError(() => handler.replaceApproved(conflicting));

    expect(error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect(error.details.idempotencyKey).toBe(request.idempotencyKey);
  });

  it('increments committedVersion per lifecycle control across distinct idempotency keys', () => {
    const handler = createReplaceApprovedHandler();
    const base = validRequest();

    const first = handler.replaceApproved(base);
    const second = handler.replaceApproved({
      ...base,
      idempotencyKey: `idem-${randomUUID()}`,
    });

    expect(first.result.committedVersion).toBe('1');
    expect(second.result.committedVersion).toBe('2');
    expect(second.result.lifecycleControlId).toBe(first.result.lifecycleControlId);
    expect(second.receiptId).not.toBe(first.receiptId);
  });

  it('requires an original financial document when the disposition is not none_internal', () => {
    const handler = createReplaceApprovedHandler();
    const base = validRequest();
    const disposition = base.financialDisposition as Record<string, unknown>;

    const error = captureError(() =>
      handler.replaceApproved({
        ...base,
        financialDisposition: {
          ...disposition,
          mode: 'reverse_unpaid',
          originalFinancialDocument: null,
        },
      }),
    );

    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(error.httpStatus).toBe(412);
  });
});
