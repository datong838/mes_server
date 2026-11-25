import { describe, expect, it } from 'vitest';

import {
  EXPENSE_RESTORE_APPROVED_SCHEMA_VERSION,
  InMemoryRestoreApprovedRepo,
  RestoreApprovedError,
  handleRestoreApproved,
  parseRestoreApprovedRequest,
  type RestoreApprovedResponse,
} from './expense.restoreApproved.handler.js';

const UUID_EXPENSE = '11111111-1111-4111-8111-111111111111';
const UUID_LIFECYCLE = '22222222-2222-4222-8222-222222222222';
const UUID_FINANCIAL_DOC = '33333333-3333-4333-8333-333333333333';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_RE = /^[1-9][0-9]{0,18}$/;

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: EXPENSE_RESTORE_APPROVED_SCHEMA_VERSION,
    expense: { expenseId: UUID_EXPENSE, version: '2' },
    lifecycleControl: { lifecycleControlId: UUID_LIFECYCLE, state: 'suspended' },
    businessDate: '2025-01-15',
    effectiveAt: '2025-01-15T03:04:05.000Z',
    reason: 'restore approved expense after suspension reason cleared',
    businessIntent: { documentId: 'BI-1001', kind: 'business-intent' },
    sourceContext: { documentId: 'SC-1001' },
    currentExpenseAdmission: { documentId: 'EA-1001' },
    impactPlan: { documentId: 'IP-1001' },
    idempotencyKey: 'idem-restore-approved-1',
    approval: { documentId: 'AP-1001' },
    financialDisposition: {
      mode: 'reverse_unpaid',
      originalFinancialDocument: { financialDocumentId: UUID_FINANCIAL_DOC },
      plan: { documentId: 'FD-PLAN-1001' },
      bankCommandAllowed: false,
    },
    allEconomicClaimsResolved: { documentId: 'ECR-1001', resolved: true },
    ...overrides,
  };
}

function withoutKey(request: Record<string, unknown>, key: string): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...request };
  delete clone[key];
  return clone;
}

async function expectError(
  work: Promise<unknown>,
  code: string,
): Promise<RestoreApprovedError> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(RestoreApprovedError);
    const err = error as RestoreApprovedError;
    expect(err.code).toBe(code);
    return err;
  }
  throw new Error(`expected rejection with code ${code} but the call resolved`);
}

describe('expense.restoreApproved handler', () => {
  it('restores an approved expense and returns a contract-shaped receipt', async () => {
    const repo = new InMemoryRestoreApprovedRepo();
    const response: RestoreApprovedResponse = await handleRestoreApproved(baseRequest(), {
      repo,
      clock: () => new Date('2025-01-15T03:05:00.000Z'),
    });

    expect(response.schemaVersion).toBe(EXPENSE_RESTORE_APPROVED_SCHEMA_VERSION);
    expect(response.receiptId).toMatch(UUID_RE);
    expect(response.businessIntent).toEqual({ documentId: 'BI-1001', kind: 'business-intent' });

    expect(response.result.expenseId).toBe(UUID_EXPENSE);
    expect(response.result.lifecycleControlId).toBe(UUID_LIFECYCLE);
    expect(response.result.lifecycleEventId).toMatch(UUID_RE);
    expect(response.result.committedVersion).toBe('3');
    expect(response.result.committedVersion).toMatch(VERSION_RE);
    expect(response.result.replacementExpenseId).toBeNull();
    expect(response.result.replacementConversionId).toBeNull();
    expect(response.result.financialDocumentIds).toEqual([UUID_FINANCIAL_DOC]);
    expect(response.result.physicalPaymentOrRefundSent).toBe(false);
    expect(response.result.secondCommandDispatched).toBe(false);

    expect(repo.size()).toBe(1);
  });

  it('rejects invalid parameters with explicit error codes', async () => {
    const repo = new InMemoryRestoreApprovedRepo();

    await expectError(
      handleRestoreApproved(withoutKey(baseRequest(), 'reason'), { repo }),
      'VALIDATION_FAILED',
    );
    await expectError(
      handleRestoreApproved(baseRequest({ schemaVersion: 'u21-expense-lifecycle.design.0' }), {
        repo,
      }),
      'VALIDATION_FAILED',
    );
    await expectError(
      handleRestoreApproved(baseRequest({ businessDate: '2025-02-30' }), { repo }),
      'VALIDATION_FAILED',
    );
    await expectError(
      handleRestoreApproved(baseRequest({ effectiveAt: '2025-01-15T03:04:05' }), { repo }),
      'VALIDATION_FAILED',
    );
    await expectError(
      handleRestoreApproved(baseRequest({ unknownField: true }), { repo }),
      'VALIDATION_FAILED',
    );
    await expectError(
      handleRestoreApproved(
        baseRequest({
          financialDisposition: {
            mode: 'reverse_unpaid',
            originalFinancialDocument: null,
            plan: { documentId: 'FD-PLAN-1001' },
            bankCommandAllowed: true,
          },
        }),
        { repo },
      ),
      'VALIDATION_FAILED',
    );
    await expectError(
      handleRestoreApproved(
        baseRequest({
          lifecycleControl: { lifecycleControlId: UUID_LIFECYCLE, state: 'approved' },
        }),
        { repo },
      ),
      'ILLEGAL_STATE_TRANSITION',
    );
    await expectError(
      handleRestoreApproved(
        baseRequest({ allEconomicClaimsResolved: { documentId: 'ECR-1001', resolved: false } }),
        { repo },
      ),
      'ECONOMIC_CLAIMS_UNRESOLVED',
    );

    expect(repo.size()).toBe(0);
  });

  it('is idempotent: replaying the same idempotencyKey returns the identical receipt', async () => {
    const repo = new InMemoryRestoreApprovedRepo();
    const request = baseRequest({ idempotencyKey: 'idem-replay-1' });

    const first = await handleRestoreApproved(request, { repo });
    const second = await handleRestoreApproved(request, { repo });

    expect(second).toEqual(first);
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.result.lifecycleEventId).toBe(first.result.lifecycleEventId);
    expect(repo.size()).toBe(1);
  });

  it('rejects reuse of an idempotencyKey with a different payload', async () => {
    const repo = new InMemoryRestoreApprovedRepo();
    await handleRestoreApproved(baseRequest({ idempotencyKey: 'idem-conflict-1' }), { repo });

    await expectError(
      handleRestoreApproved(
        baseRequest({ idempotencyKey: 'idem-conflict-1', reason: 'a different reason' }),
        { repo },
      ),
      'IDEMPOTENCY_KEY_REUSED',
    );
    expect(repo.size()).toBe(1);
  });

  it('validates the request before any side effect and rejects non-object input', () => {
    expect(() => parseRestoreApprovedRequest(null)).toThrow(RestoreApprovedError);
    expect(() => parseRestoreApprovedRequest('not-an-object')).toThrow(RestoreApprovedError);

    const command = parseRestoreApprovedRequest(baseRequest({ idempotencyKey: 'idem-parse-1' }));
    expect(command.expenseId).toBe(UUID_EXPENSE);
    expect(command.lifecycleControlId).toBe(UUID_LIFECYCLE);
    expect(command.financialDisposition.bankCommandAllowed).toBe(false);
    expect(command.baseVersion).toBe('2');
  });
});
