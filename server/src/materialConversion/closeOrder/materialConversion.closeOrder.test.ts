import { describe, expect, it } from 'vitest';
import {
  CLOSE_ORDER_SCHEMA_VERSION,
  InMemoryCloseOrderStore,
  handleCloseOrder,
  validateCloseOrderRequest,
  type CloseOrderErrorCode,
  type CloseOrderFailureOutcome,
  type CloseOrderOutcome,
  type CloseOrderResponse,
} from './materialConversion.closeOrder.handler.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const CONVERSION_ORDER_ID = '11111111-1111-4111-8111-111111111111';
const SUBCONTRACT_ORDER_ID = '22222222-2222-4222-8222-222222222222';
const APPROVAL_BINDING_ID = '33333333-3333-4333-8333-333333333333';
const POLICY_REVISION_ID = '44444444-4444-4444-8444-444444444444';
const RECONCILIATION_DOC_ID = '55555555-5555-4555-8555-555555555555';
const INPUT_ID = '66666666-6666-4666-8666-666666666666';
const OUTPUT_ID = '77777777-7777-4777-8777-777777777777';
const BATCH_ID = '88888888-8888-4888-8888-888888888888';

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: CLOSE_ORDER_SCHEMA_VERSION,
    idempotencyKey: 'close-order-0001',
    approvalBindingId: APPROVAL_BINDING_ID,
    policyRevisionId: POLICY_REVISION_ID,
    sourceContext: { id: RECONCILIATION_DOC_ID, type: 'conversion.source-context' },
    reason: '完成转换对账后关单',
    conversionOrder: {
      id: CONVERSION_ORDER_ID,
      rootVersion: '3',
      batchId: BATCH_ID,
      inputIds: [INPUT_ID],
      outputIds: [OUTPUT_ID],
      attributionIds: [],
      lossIds: [],
      sourceAllocationIds: [],
      inventoryTxnIds: [],
    },
    subcontractOrder: {
      id: SUBCONTRACT_ORDER_ID,
      subcontractReceiptIds: [],
    },
    completeReconciliation: {
      id: RECONCILIATION_DOC_ID,
      type: 'conversion.reconciliation-archive',
    },
    ...overrides,
  };
}

function expectSuccess(outcome: CloseOrderOutcome): CloseOrderResponse {
  if (!outcome.ok) {
    throw new Error(`expected success, got ${outcome.error.code}: ${outcome.error.message}`);
  }
  expect(outcome.httpStatus).toBe(200);
  return outcome.body;
}

function expectFailure(outcome: CloseOrderOutcome): CloseOrderFailureOutcome {
  if (outcome.ok) {
    throw new Error('expected failure outcome');
  }
  return outcome;
}

function expectValidationFailure(raw: unknown, code: CloseOrderErrorCode, field?: string): void {
  const result = validateCloseOrderRequest(raw);
  if (result.ok) {
    throw new Error('expected validation failure');
  }
  expect(result.code).toBe(code);
  if (field !== undefined) {
    expect(result.field).toBe(field);
  }
}

describe('materialConversion.closeOrder', () => {
  it('关闭转换单并返回完整的关单回执快照', () => {
    const store = new InMemoryCloseOrderStore();
    const outcome = handleCloseOrder(baseRequest(), {
      store,
      clock: () => new Date('2024-05-01T08:30:00.000Z'),
    });

    const body = expectSuccess(outcome);
    expect(body.schemaVersion).toBe(CLOSE_ORDER_SCHEMA_VERSION);
    expect(body.replayed).toBe(false);
    expect(body.completedAt).toBe('2024-05-01T08:30:00.000Z');
    expect(UUID_PATTERN.test(body.receiptId)).toBe(true);
    expect(UUID_PATTERN.test(body.snapshotId)).toBe(true);

    expect(body.result.state).toBe('closed');
    expect(body.result.conversionOrderId).toBe(CONVERSION_ORDER_ID);
    expect(body.result.subcontractOrderId).toBe(SUBCONTRACT_ORDER_ID);
    expect(UUID_PATTERN.test(body.result.resolutionId)).toBe(true);
    expect(body.result.rootVersion).toBe('3');
    expect(body.result.batchId).toBe(BATCH_ID);
    expect(body.result.inputIds).toEqual([INPUT_ID]);
    expect(body.result.outputIds).toEqual([OUTPUT_ID]);
    expect(body.result.attributionIds).toEqual([]);
    expect(body.result.lossIds).toEqual([]);
    expect(body.result.subcontractReceiptIds).toEqual([]);
    expect(body.result.sourceAllocationIds).toEqual([]);
    expect(body.result.inventoryTxnIds).toEqual([]);
    expect(body.result.reconciliationArchive).toEqual({
      id: RECONCILIATION_DOC_ID,
      type: 'conversion.reconciliation-archive',
    });
    expect(body.result.qualificationGranted).toBe(false);
    expect(body.result.financialPaymentRequested).toBe(false);
    expect(body.result.externalActuationRequested).toBe(false);

    expect(store.size).toBe(1);
  });

  it('拒绝不符合冻结契约的入参并返回明确错误码', () => {
    expectValidationFailure(null, 'INVALID_ARGUMENT');

    const missingReason = baseRequest();
    delete missingReason.reason;
    expectValidationFailure(missingReason, 'MISSING_FIELD', 'reason');

    expectValidationFailure(
      baseRequest({ approvalBindingId: 'not-a-uuid' }),
      'INVALID_ARGUMENT',
      'approvalBindingId',
    );

    expectValidationFailure(
      baseRequest({ schemaVersion: 'u21-material-conversion.design.0' }),
      'INVALID_ARGUMENT',
      'schemaVersion',
    );

    expectValidationFailure(
      baseRequest({ unexpected: true }),
      'INVALID_ARGUMENT',
      'unexpected',
    );

    expectValidationFailure(
      baseRequest({ reason: 'x'.repeat(2001) }),
      'INVALID_ARGUMENT',
      'reason',
    );

    expectValidationFailure(
      baseRequest({ conversionOrder: {} }),
      'INVALID_ARGUMENT',
      'conversionOrder',
    );

    const store = new InMemoryCloseOrderStore();
    const failure = expectFailure(
      handleCloseOrder(baseRequest({ idempotencyKey: '' }), { store }),
    );
    expect(failure.httpStatus).toBe(400);
    expect(failure.error.code).toBe('INVALID_ARGUMENT');
    expect(failure.error.field).toBe('idempotencyKey');
    expect(store.size).toBe(0);
  });

  it('重复提交同一幂等键返回首次回执（幂等）', () => {
    const store = new InMemoryCloseOrderStore();
    const first = expectSuccess(
      handleCloseOrder(baseRequest(), {
        store,
        clock: () => new Date('2024-06-01T00:00:00.000Z'),
      }),
    );
    const second = expectSuccess(
      handleCloseOrder(baseRequest(), {
        store,
        clock: () => new Date('2024-06-02T00:00:00.000Z'),
      }),
    );

    expect(second).toEqual(first);
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(second.completedAt).toBe('2024-06-01T00:00:00.000Z');
    expect(second.replayed).toBe(false);
    expect(store.size).toBe(1);
    expect(store.findByIdempotencyKey('close-order-0001')?.response.receiptId).toBe(first.receiptId);
  });

  it('同一幂等键携带不同载荷时返回 409 IDEMPOTENCY_CONFLICT', () => {
    const store = new InMemoryCloseOrderStore();
    expectSuccess(handleCloseOrder(baseRequest(), { store }));

    const failure = expectFailure(
      handleCloseOrder(baseRequest({ reason: '第二次提交换了一个理由' }), { store }),
    );
    expect(failure.httpStatus).toBe(409);
    expect(failure.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(failure.error.field).toBe('idempotencyKey');
    expect(store.size).toBe(1);
  });

  it('转换单已关闭时用新幂等键再次关单返回 409 ALREADY_CLOSED', () => {
    const store = new InMemoryCloseOrderStore();
    const first = expectSuccess(handleCloseOrder(baseRequest(), { store }));

    const failure = expectFailure(
      handleCloseOrder(baseRequest({ idempotencyKey: 'close-order-0002' }), { store }),
    );
    expect(failure.httpStatus).toBe(409);
    expect(failure.error.code).toBe('ALREADY_CLOSED');
    expect(failure.error.message).toContain(first.receiptId);
    expect(store.size).toBe(1);
  });

  it('归一化标识列表并且不改变未关闭域的隐式副作用', () => {
    const store = new InMemoryCloseOrderStore();
    const body = expectSuccess(
      handleCloseOrder(
        baseRequest({
          conversionOrder: {
            id: CONVERSION_ORDER_ID,
            rootVersion: '12',
            inputIds: [INPUT_ID, 'not-a-uuid', 42],
            outputIds: [OUTPUT_ID],
          },
          subcontractOrder: {
            id: SUBCONTRACT_ORDER_ID,
            subcontractReceiptIds: ['bad-id'],
          },
        }),
        { store },
      ),
    );

    expect(body.result.inputIds).toEqual([INPUT_ID]);
    expect(body.result.outputIds).toEqual([OUTPUT_ID]);
    expect(body.result.subcontractReceiptIds).toEqual([]);
    expect(body.result.batchId).toBeNull();
    expect(body.result.rootVersion).toBe('12');
    expect(body.result.qualificationGranted).toBe(false);
    expect(body.result.financialPaymentRequested).toBe(false);
    expect(body.result.externalActuationRequested).toBe(false);
  });
});
