import { describe, expect, it } from 'vitest';

import {
  RECORD_LOSS_SCHEMA_VERSION,
  RecordLossError,
  createInMemoryIdempotencyStore,
  createInMemoryRepo,
  createRecordLossHandler,
  parseRecordLossRequest,
  type BatchSnapshot,
  type InputSnapshot,
  type RecordLossResponse,
} from './materialConversion.recordLoss.handler.js';

const BATCH_ID = '11111111-1111-4111-8111-111111111111';
const INPUT_ID = '22222222-2222-4222-8222-222222222222';
const CONVERSION_ORDER_ID = '33333333-3333-4333-8333-333333333333';
const SUBCONTRACT_ORDER_ID = '44444444-4444-4444-8444-444444444444';
const APPROVAL_BINDING_ID = '55555555-5555-4555-8555-555555555555';
const POLICY_REVISION_ID = '66666666-6666-4666-8666-666666666666';
const UNKNOWN_BATCH_ID = '99999999-9999-4999-8999-999999999999';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BATCHES: readonly BatchSnapshot[] = [
  { batchId: BATCH_ID, conversionOrderId: CONVERSION_ORDER_ID, state: 'open' },
];
const INPUTS: readonly InputSnapshot[] = [
  { inputId: INPUT_ID, batchId: BATCH_ID, availableQuantity: 100 },
];

function makeRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: RECORD_LOSS_SCHEMA_VERSION,
    idempotencyKey: 'loss-key-1',
    approvalBindingId: APPROVAL_BINDING_ID,
    policyRevisionId: POLICY_REVISION_ID,
    sourceContext: { kind: 'work_order', refId: SUBCONTRACT_ORDER_ID },
    reason: 'material damaged during handling',
    conversionOrder: {
      conversionOrderId: CONVERSION_ORDER_ID,
      subcontractOrderId: SUBCONTRACT_ORDER_ID,
      rootVersion: '3',
      state: 'open',
    },
    batchId: BATCH_ID,
    inputId: INPUT_ID,
    quantity: { value: 2.5, unit: 'kg' },
    reasonCode: 'DAMAGE',
    physicalEvidence: { kind: 'photo', refId: 'evidence-0001' },
    ...overrides,
  };
}

function omit(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...source };
  delete copy[key];
  return copy;
}

function setup(options: { batches?: readonly BatchSnapshot[]; inputs?: readonly InputSnapshot[] } = {}) {
  const repo = createInMemoryRepo({
    batches: options.batches ?? BATCHES,
    inputs: options.inputs ?? INPUTS,
  });
  const idempotency = createInMemoryIdempotencyStore();
  let sequence = 0;
  const handler = createRecordLossHandler({
    repo,
    idempotency,
    now: () => new Date('2024-05-01T12:00:00.000Z'),
    newId: () => {
      sequence += 1;
      return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, '0')}`;
    },
  });
  return { repo, idempotency, handler };
}

async function expectRecordLossError(
  action: Promise<unknown>,
  code: RecordLossError['code'],
  field?: string,
): Promise<RecordLossError> {
  try {
    await action;
  } catch (error) {
    expect(error).toBeInstanceOf(RecordLossError);
    const recordLossError = error as RecordLossError;
    expect(recordLossError.code).toBe(code);
    if (field !== undefined) {
      expect(recordLossError.details).toMatchObject({ field });
    }
    return recordLossError;
  }
  throw new Error(`expected RecordLossError with code ${code} but the call resolved`);
}

describe('materialConversion.recordLoss', () => {
  it('records a material loss and returns the frozen response envelope', async () => {
    const { repo, handler } = setup();

    const response: RecordLossResponse = await handler(makeRequest());

    expect(response.schemaVersion).toBe(RECORD_LOSS_SCHEMA_VERSION);
    expect(response.receiptId).toMatch(UUID_PATTERN);
    expect(response.snapshotId).toMatch(UUID_PATTERN);
    expect(response.completedAt).toBe('2024-05-01T12:00:00.000Z');
    expect(response.replayed).toBe(false);

    expect(response.result.conversionOrderId).toBe(CONVERSION_ORDER_ID);
    expect(response.result.subcontractOrderId).toBe(SUBCONTRACT_ORDER_ID);
    expect(response.result.rootVersion).toBe('3');
    expect(response.result.state).toBe('open');
    expect(response.result.resolutionId).toMatch(UUID_PATTERN);
    expect(response.result.batchId).toBe(BATCH_ID);
    expect(response.result.inputIds).toEqual([INPUT_ID]);
    expect(response.result.lossIds).toHaveLength(1);
    expect(response.result.lossIds[0]).toMatch(UUID_PATTERN);
    expect(response.result.outputIds).toEqual([]);
    expect(response.result.attributionIds).toEqual([]);
    expect(response.result.subcontractReceiptIds).toEqual([]);
    expect(response.result.sourceAllocationIds).toEqual([]);
    expect(response.result.inventoryTxnIds).toHaveLength(1);
    expect(response.result.reconciliationArchive['role']).toBe('reconciliation_archive');
    expect(response.result.qualificationGranted).toBe(false);
    expect(response.result.financialPaymentRequested).toBe(false);
    expect(response.result.externalActuationRequested).toBe(false);

    expect(repo.losses).toHaveLength(1);
    expect(repo.losses[0]?.quantity).toBe(2.5);
    expect(repo.losses[0]?.unit).toBe('kg');
    expect(repo.losses[0]?.reasonCode).toBe('DAMAGE');
  });

  it('rejects unknown properties because additionalProperties is false', async () => {
    const { handler, repo } = setup();

    await expectRecordLossError(handler(makeRequest({ unexpectedField: true })), 'VALIDATION_FAILED', 'unexpectedField');

    expect(repo.losses).toHaveLength(0);
  });

  it('rejects a request that misses the mandatory reason field', async () => {
    const { handler, repo } = setup();

    await expectRecordLossError(handler(omit(makeRequest(), 'reason')), 'VALIDATION_FAILED', 'reason');

    expect(repo.losses).toHaveLength(0);
  });

  it('rejects malformed schema version, identifiers and quantities', async () => {
    const { handler } = setup();

    await expectRecordLossError(handler(makeRequest({ schemaVersion: 'v0' })), 'VALIDATION_FAILED', 'schemaVersion');
    await expectRecordLossError(handler(makeRequest({ batchId: 'not-a-uuid' })), 'VALIDATION_FAILED', 'batchId');
    await expectRecordLossError(
      handler(makeRequest({ quantity: { value: -1, unit: 'kg' } })),
      'VALIDATION_FAILED',
      'quantity.value',
    );
    await expectRecordLossError(
      handler(makeRequest({ conversionOrder: { conversionOrderId: CONVERSION_ORDER_ID } })),
      'VALIDATION_FAILED',
      'conversionOrder.subcontractOrderId',
    );
  });

  it('returns the identical receipt for a duplicated submission (idempotent replay)', async () => {
    const { handler, repo, idempotency } = setup();
    const request = makeRequest();

    const first = await handler(request);
    const second = await handler(request);

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(repo.losses).toHaveLength(1);
    expect(idempotency.entries.size).toBe(1);
  });

  it('rejects a replayed idempotency key that carries a different payload', async () => {
    const { handler, repo } = setup();

    await handler(makeRequest());
    await expectRecordLossError(
      handler(makeRequest({ reason: 'a different reason for the same key' })),
      'IDEMPOTENCY_KEY_CONFLICT',
    );

    expect(repo.losses).toHaveLength(1);
  });

  it('rejects a loss for an unknown batch', async () => {
    const { handler, repo } = setup();

    await expectRecordLossError(handler(makeRequest({ batchId: UNKNOWN_BATCH_ID })), 'BATCH_NOT_FOUND');

    expect(repo.losses).toHaveLength(0);
  });

  it('rejects a loss larger than the available input quantity', async () => {
    const { handler, repo } = setup();

    await expectRecordLossError(
      handler(makeRequest({ quantity: { value: 500, unit: 'kg' } })),
      'INSUFFICIENT_INPUT_QUANTITY',
    );

    expect(repo.losses).toHaveLength(0);
  });

  it('normalises a quantity without a unit through the schema parser', () => {
    const parsed = parseRecordLossRequest(makeRequest({ quantity: { value: 4 } }));

    expect(parsed.quantity).toEqual({ value: 4, unit: null });
    expect(parsed.idempotencyKey).toBe('loss-key-1');
    expect(parsed.schemaVersion).toBe(RECORD_LOSS_SCHEMA_VERSION);
  });
});
