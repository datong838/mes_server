import { describe, expect, it } from 'vitest';
import {
  InMemoryReverseApprovedRepo,
  SCHEMA_VERSION,
  createReverseApprovedHandler,
  type ReverseApprovedOutcome,
} from './expense.reverseApproved.handler.js';

const EXPENSE_ID = '11111111-1111-4111-8111-111111111111';
const LIFECYCLE_CONTROL_ID = '22222222-2222-4222-8222-222222222222';
const BUSINESS_INTENT_ID = '33333333-3333-4333-8333-333333333333';
const SOURCE_CONTEXT_ID = '44444444-4444-4444-8444-444444444444';
const ADMISSION_ID = '55555555-5555-4555-8555-555555555555';
const IMPACT_PLAN_ID = '66666666-6666-4666-8666-666666666666';
const APPROVAL_ID = '77777777-7777-4777-8777-777777777777';
const FINANCIAL_PLAN_ID = '88888888-8888-4888-8888-888888888888';
const FINANCIAL_DOCUMENT_ID = '99999999-9999-4999-8999-999999999999';
const CLAIMS_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

type Success = Extract<ReverseApprovedOutcome, { ok: true }>;
type Failure = Extract<ReverseApprovedOutcome, { ok: false }>;

function expectSuccess(outcome: ReverseApprovedOutcome): Success {
  if (!outcome.ok) {
    throw new Error(`expected success, received ${outcome.error.code}: ${outcome.error.message}`);
  }
  return outcome;
}

function expectFailure(outcome: ReverseApprovedOutcome): Failure {
  if (outcome.ok) {
    throw new Error('expected failure, received success');
  }
  return outcome;
}

function makeRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    expense: { id: EXPENSE_ID, status: 'approved', version: '3' },
    lifecycleControl: { id: LIFECYCLE_CONTROL_ID, version: '3' },
    businessDate: '2024-05-20',
    effectiveAt: '2024-05-20T10:15:30.000Z',
    reason: 'approved in error, reversal requested by finance',
    businessIntent: { id: BUSINESS_INTENT_ID },
    sourceContext: { id: SOURCE_CONTEXT_ID },
    currentExpenseAdmission: { id: ADMISSION_ID },
    impactPlan: { id: IMPACT_PLAN_ID },
    idempotencyKey: 'idem-reverse-1',
    approval: { id: APPROVAL_ID },
    financialDisposition: {
      mode: 'reverse_unpaid',
      originalFinancialDocument: null,
      plan: { id: FINANCIAL_PLAN_ID },
      bankCommandAllowed: false,
    },
    allEconomicClaimsResolved: { id: CLAIMS_ID },
    ...overrides,
  };
}

function withoutKey(key: string): Record<string, unknown> {
  const source = makeRequest();
  const clone: Record<string, unknown> = {};
  for (const current of Object.keys(source)) {
    if (current !== key) clone[current] = source[current];
  }
  return clone;
}

describe('expense.reverseApproved', () => {
  it('commits the reversal and returns a contract-shaped receipt', () => {
    const handler = createReverseApprovedHandler();
    const outcome = expectSuccess(handler(makeRequest()));

    expect(outcome.status).toBe(201);
    expect(outcome.replayed).toBe(false);
    expect(outcome.body.schemaVersion).toBe(SCHEMA_VERSION);
    expect(outcome.body.receiptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(outcome.body.result.expenseId).toBe(EXPENSE_ID);
    expect(outcome.body.result.lifecycleControlId).toBe(LIFECYCLE_CONTROL_ID);
    expect(outcome.body.result.committedVersion).toBe('4');
    expect(outcome.body.result.replacementExpenseId).toBeNull();
    expect(outcome.body.result.replacementConversionId).toBeNull();
    expect(outcome.body.result.financialDocumentIds).toEqual([]);
    expect(outcome.body.result.physicalPaymentOrRefundSent).toBe(false);
    expect(outcome.body.result.secondCommandDispatched).toBe(false);
  });

  it('replays an identical submission without a second lifecycle event (idempotent)', () => {
    const repo = new InMemoryReverseApprovedRepo();
    const handler = createReverseApprovedHandler({ repo });

    const first = expectSuccess(handler(makeRequest()));
    const second = expectSuccess(handler(makeRequest()));

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.replayed).toBe(true);
    expect(second.body.receiptId).toBe(first.body.receiptId);
    expect(second.body.result.lifecycleEventId).toBe(first.body.result.lifecycleEventId);
    expect(repo.size).toBe(1);
  });

  it('rejects a payload missing a required field', () => {
    const handler = createReverseApprovedHandler();
    const failure = expectFailure(handler(withoutKey('idempotencyKey')));

    expect(failure.status).toBe(400);
    expect(failure.error.code).toBe('INVALID_ARGUMENT');
    expect(failure.error.details.join('|')).toContain('$.idempotencyKey');
  });

  it('rejects an effectiveAt without a timezone offset', () => {
    const handler = createReverseApprovedHandler();
    const outcome = handler(makeRequest({ effectiveAt: '2024-05-20T10:15:30' }));
    const failure = expectFailure(outcome);

    expect(failure.status).toBe(400);
    expect(failure.error.code).toBe('INVALID_ARGUMENT');
    expect(failure.error.details.join('|')).toContain('$.effectiveAt');
  });

  it('rejects an unknown financial disposition mode', () => {
    const handler = createReverseApprovedHandler();
    const outcome = handler(
      makeRequest({
        financialDisposition: {
          mode: 'send_bank_transfer',
          originalFinancialDocument: null,
          plan: { id: FINANCIAL_PLAN_ID },
          bankCommandAllowed: false,
        },
      }),
    );
    const failure = expectFailure(outcome);

    expect(failure.status).toBe(400);
    expect(failure.error.code).toBe('INVALID_ARGUMENT');
    expect(failure.error.details.join('|')).toContain('$.financialDisposition.mode');
  });

  it('rejects the same idempotencyKey with a different payload', () => {
    const repo = new InMemoryReverseApprovedRepo();
    const handler = createReverseApprovedHandler({ repo });

    expectSuccess(handler(makeRequest()));
    const failure = expectFailure(handler(makeRequest({ reason: 'a completely different reason' })));

    expect(failure.status).toBe(409);
    expect(failure.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(repo.size).toBe(1);
  });

  it('rejects an unsupported schemaVersion', () => {
    const handler = createReverseApprovedHandler();
    const failure = expectFailure(handler(makeRequest({ schemaVersion: 'u21-expense-lifecycle.design.0' })));

    expect(failure.status).toBe(422);
    expect(failure.error.code).toBe('UNSUPPORTED_SCHEMA_VERSION');
  });

  it('rejects a reversal when the expense is not approved', () => {
    const handler = createReverseApprovedHandler();
    const failure = expectFailure(
      handler(makeRequest({ expense: { id: EXPENSE_ID, status: 'draft', version: '3' } })),
    );

    expect(failure.status).toBe(409);
    expect(failure.error.code).toBe('LIFECYCLE_STATE_INVALID');
  });

  it('collects the original financial document id when present', () => {
    const handler = createReverseApprovedHandler();
    const outcome = expectSuccess(
      handler(
        makeRequest({
          financialDisposition: {
            mode: 'retain_unchanged',
            originalFinancialDocument: { id: FINANCIAL_DOCUMENT_ID },
            plan: { id: FINANCIAL_PLAN_ID },
            bankCommandAllowed: false,
          },
        }),
      ),
    );

    expect(outcome.body.result.financialDocumentIds).toEqual([FINANCIAL_DOCUMENT_ID]);
    expect(outcome.body.result.physicalPaymentOrRefundSent).toBe(false);
    expect(outcome.body.result.secondCommandDispatched).toBe(false);
  });

  it('rejects issue_credit_and_replacement because replacement documents are not part of this command', () => {
    const handler = createReverseApprovedHandler();
    const failure = expectFailure(
      handler(
        makeRequest({
          financialDisposition: {
            mode: 'issue_credit_and_replacement',
            originalFinancialDocument: { id: FINANCIAL_DOCUMENT_ID },
            plan: { id: FINANCIAL_PLAN_ID },
            bankCommandAllowed: false,
          },
        }),
      ),
    );

    expect(failure.status).toBe(422);
    expect(failure.error.code).toBe('UNSUPPORTED_FINANCIAL_DISPOSITION');
  });
});
