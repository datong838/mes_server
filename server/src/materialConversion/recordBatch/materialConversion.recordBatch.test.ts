import { describe, expect, it } from 'vitest';

import {
  InMemoryMaterialConversionRepo,
  MATERIAL_CONVERSION_SCHEMA_VERSION,
  MaterialConversionError,
  MaterialConversionRecordBatchHandler,
  validateRecordBatchRequest,
} from './materialConversion.recordBatch.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONVERSION_ORDER_ID = '44444444-4444-4444-8444-444444444444';
const SUBCONTRACT_ORDER_ID = '55555555-5555-4555-8555-555555555555';
const EVIDENCE_DOCUMENT_ID = '66666666-6666-4666-8666-666666666666';

function makeRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: MATERIAL_CONVERSION_SCHEMA_VERSION,
    idempotencyKey: 'idem-batch-0001',
    approvalBindingId: '11111111-1111-4111-8111-111111111111',
    policyRevisionId: '22222222-2222-4222-8222-222222222222',
    sourceContext: {
      documentId: '33333333-3333-4333-8333-333333333333',
      documentType: 'conversion-order',
      revision: '7',
    },
    reason: 'subcontract batch consumption booked against the approved conversion order',
    conversionOrder: { orderId: CONVERSION_ORDER_ID },
    subcontractOrder: { orderId: SUBCONTRACT_ORDER_ID },
    sourceNamespace: 'mes.material-conversion',
    sourceEventKey: 'evt-batch-0001',
    supplierBatchReference: 'SUPPLIER-BATCH-2024-0001',
    occurredAt: '2024-05-01T08:15:00.000Z',
    physicalEvidence: { documentId: EVIDENCE_DOCUMENT_ID, documentType: 'weighing-ticket' },
    inputs: [{ lineNo: 1, quantity: '12.5000', uom: 'KG' }],
    ...overrides,
  };
}

function createHandler(): MaterialConversionRecordBatchHandler {
  let counter = 0;
  return new MaterialConversionRecordBatchHandler({
    repo: new InMemoryMaterialConversionRepo(),
    clock: { now: () => new Date('2024-05-01T09:30:00.000Z') },
    idGenerator: {
      next: () => {
        counter += 1;
        return '00000000-0000-4000-8000-' + String(counter).padStart(12, '0');
      },
    },
  });
}

function captureError(run: () => unknown): MaterialConversionError {
  try {
    run();
  } catch (error) {
    if (error instanceof MaterialConversionError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the handler to throw a MaterialConversionError');
}

describe('materialConversion.recordBatch', () => {
  it('records a subcontract batch and returns a schema conformant receipt', () => {
    const handler = createHandler();
    const response = handler.handle(makeRequest());

    expect(response.schemaVersion).toBe(MATERIAL_CONVERSION_SCHEMA_VERSION);
    expect(response.receiptId).toMatch(UUID_PATTERN);
    expect(response.snapshotId).toMatch(UUID_PATTERN);
    expect(response.receiptId).not.toBe(response.snapshotId);
    expect(response.completedAt).toBe('2024-05-01T09:30:00.000Z');
    expect(response.replayed).toBe(false);

    const result = response.result;
    expect(result.conversionOrderId).toBe(CONVERSION_ORDER_ID);
    expect(result.subcontractOrderId).toBe(SUBCONTRACT_ORDER_ID);
    expect(result.rootVersion).toBe('1');
    expect(result.state).toBe('open');
    expect(result.resolutionId).toMatch(UUID_PATTERN);
    expect(result.batchId).toBeNull();
    expect(result.inputIds).toHaveLength(1);
    expect(result.inputIds[0] ?? '').toMatch(UUID_PATTERN);
    expect(result.outputIds).toEqual([]);
    expect(result.attributionIds).toEqual([]);
    expect(result.lossIds).toEqual([]);
    expect(result.subcontractReceiptIds).toEqual([]);
    expect(result.sourceAllocationIds).toEqual([]);
    expect(result.inventoryTxnIds).toEqual([]);
    expect(result.reconciliationArchive).toEqual({
      documentId: EVIDENCE_DOCUMENT_ID,
      documentType: 'weighing-ticket',
    });
    expect(result.qualificationGranted).toBe(false);
    expect(result.financialPaymentRequested).toBe(false);
    expect(result.externalActuationRequested).toBe(false);
  });

  it('rejects an invalid request payload with INVALID_REQUEST details', () => {
    const handler = createHandler();
    const error = captureError(() => handler.handle(makeRequest({ reason: '', unexpectedField: 'nope' })));

    expect(error.code).toBe('INVALID_REQUEST');
    expect(error.issues.some((issue) => issue.path === 'reason')).toBe(true);
    expect(error.issues.some((issue) => issue.path === 'unexpectedField')).toBe(true);
  });

  it('rejects a request whose inputs array is empty', () => {
    const handler = createHandler();
    const error = captureError(() => handler.handle(makeRequest({ inputs: [] })));

    expect(error.code).toBe('INVALID_REQUEST');
    expect(error.issues.some((issue) => issue.path === 'inputs')).toBe(true);
  });

  it('replays the stored receipt for a duplicated idempotency key', () => {
    const handler = createHandler();
    const first = handler.handle(makeRequest());
    const second = handler.handle(makeRequest());

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(second.completedAt).toBe(first.completedAt);
    expect(second.replayed).toBe(false);
    expect(second.result).toEqual(first.result);
  });

  it('rejects a duplicated idempotency key that carries a different payload', () => {
    const handler = createHandler();
    handler.handle(makeRequest());

    const error = captureError(() => handler.handle(makeRequest({ reason: 'a different reason for the same key' })));

    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.issues.some((issue) => issue.path === 'idempotencyKey')).toBe(true);
  });

  it('increments rootVersion for a new batch on the same conversion order', () => {
    const handler = createHandler();
    const first = handler.handle(makeRequest({ idempotencyKey: 'idem-batch-0001' }));
    const second = handler.handle(makeRequest({ idempotencyKey: 'idem-batch-0002' }));

    expect(first.result.rootVersion).toBe('1');
    expect(second.result.rootVersion).toBe('2');
    expect(second.receiptId).not.toBe(first.receiptId);
  });

  it('exposes a validator that accepts a well formed request', () => {
    const parsed = validateRecordBatchRequest(makeRequest());

    expect(parsed.idempotencyKey).toBe('idem-batch-0001');
    expect(parsed.inputs).toHaveLength(1);
    expect(parsed.occurredAt).toBe('2024-05-01T08:15:00.000Z');
  });
});
