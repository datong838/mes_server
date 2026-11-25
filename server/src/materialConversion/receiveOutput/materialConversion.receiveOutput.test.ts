import { describe, expect, it } from 'vitest';

import {
  InMemoryReceiveOutputRepository,
  SCHEMA_VERSION,
  createReceiveOutputHandler,
  deterministicUuid,
  validateReceiveOutputRequest,
} from './materialConversion.receiveOutput.handler.js';
import type {
  ReceiveOutputHandler,
  ReceiveOutputResponse,
} from './materialConversion.receiveOutput.handler.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FIXED_NOW = new Date('2025-01-15T09:00:00.000Z');

const IDS = {
  approvalBindingId: '11111111-1111-4111-8111-111111111111',
  policyRevisionId: '22222222-2222-4222-8222-222222222222',
  sourceContext: '33333333-3333-4333-8333-333333333333',
  conversionOrder: '44444444-4444-4444-8444-444444444444',
  subcontractOrder: '55555555-5555-4555-8555-555555555555',
  batchId: '66666666-6666-4666-8666-666666666666',
  outputLotId: '77777777-7777-4777-8777-777777777777',
  stockReceiptPlan: '88888888-8888-4888-8888-888888888888',
  inputA: '99999999-9999-4999-8999-999999999999',
  inputB: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  subcontractReceipt: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  originalEvidence: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
} as const;

function baseRequest(): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-receive-output-0001',
    approvalBindingId: IDS.approvalBindingId,
    policyRevisionId: IDS.policyRevisionId,
    sourceContext: {
      documentId: IDS.sourceContext,
      documentType: 'material_conversion_request',
      revision: '3',
    },
    reason: 'subcontract output received at dock 2',
    conversionOrder: { id: IDS.conversionOrder, version: '3' },
    subcontractOrder: { id: IDS.subcontractOrder, version: '2' },
    batchId: IDS.batchId,
    receiptMode: {
      kind: 'create_actual',
      outputLotId: IDS.outputLotId,
      receivedAt: '2025-01-15T08:30:00.000Z',
      outputQuantity: { amount: 120.5, unit: 'kg' },
      outputKind: 'good',
      stockReceiptPlan: {
        documentId: IDS.stockReceiptPlan,
        documentType: 'stock_receipt_plan',
        revision: '1',
      },
    },
    allocations: [
      { inputId: IDS.inputA, quantity: { amount: 60, unit: 'kg' } },
      { inputId: IDS.inputB, quantity: { amount: 60.5, unit: 'kg' } },
    ],
  };
}

function bindExistingRequest(): Record<string, unknown> {
  const request = baseRequest();
  request['idempotencyKey'] = 'idem-receive-output-0002';
  request['receiptMode'] = {
    kind: 'bind_existing',
    subcontractReceipt: {
      id: IDS.subcontractReceipt,
      receivedQuantity: { amount: 120, unit: 'kg' },
    },
    measuredOutput: { amount: 118, unit: 'kg' },
    outputKind: 'reject',
    originalReceiptEvidence: {
      documentId: IDS.originalEvidence,
      documentType: 'subcontract_receipt_evidence',
      revision: '1',
    },
  };
  return request;
}

function newRig(): { handler: ReceiveOutputHandler; repository: InMemoryReceiveOutputRepository } {
  const repository = new InMemoryReceiveOutputRepository();
  const handler = createReceiveOutputHandler({ repository, now: () => FIXED_NOW });
  return { handler, repository };
}

function expectSuccess(result: ReturnType<ReceiveOutputHandler>): ReceiveOutputResponse {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

describe('materialConversion.receiveOutput', () => {
  it('materialises a create_actual receipt (happy path)', () => {
    const { handler, repository } = newRig();

    const value = expectSuccess(handler(baseRequest()));

    expect(value.schemaVersion).toBe(SCHEMA_VERSION);
    expect(value.replayed).toBe(false);
    expect(value.completedAt).toBe('2025-01-15T09:00:00.000Z');
    expect(value.receiptId).toMatch(UUID_RE);
    expect(value.snapshotId).toMatch(UUID_RE);
    expect(value.receiptId).not.toBe(value.snapshotId);

    const result = value.result;
    expect(result.conversionOrderId).toBe(IDS.conversionOrder);
    expect(result.subcontractOrderId).toBe(IDS.subcontractOrder);
    expect(result.rootVersion).toBe('4');
    expect(result.state).toBe('open');
    expect(result.resolutionId).toMatch(UUID_RE);
    expect(result.batchId).toBe(IDS.batchId);
    expect(result.inputIds).toEqual([IDS.inputA, IDS.inputB]);
    expect(result.outputIds).toEqual([IDS.outputLotId]);
    expect(result.sourceAllocationIds).toHaveLength(2);
    expect(result.attributionIds).toHaveLength(2);
    expect(result.lossIds).toHaveLength(0);
    expect(result.subcontractReceiptIds).toHaveLength(0);
    expect(result.inventoryTxnIds).toHaveLength(1);
    expect(result.reconciliationArchive).toMatchObject({ documentType: 'reconciliation_archive' });
    expect(result.qualificationGranted).toBe(false);
    expect(result.financialPaymentRequested).toBe(false);
    expect(result.externalActuationRequested).toBe(false);

    expect(repository.size).toBe(1);
    expect(repository.findByIdempotencyKey('idem-receive-output-0001')).toBeDefined();

    // Response must be JSON-serialisable without loss.
    expect(JSON.parse(JSON.stringify(value))).toEqual(value);
  });

  it('binds an existing subcontract receipt (bind_existing branch)', () => {
    const { handler, repository } = newRig();

    const value = expectSuccess(handler(bindExistingRequest()));

    expect(value.result.state).toBe('closed');
    expect(value.result.subcontractReceiptIds).toEqual([IDS.subcontractReceipt]);
    expect(value.result.inventoryTxnIds).toHaveLength(0);
    expect(value.result.lossIds).toHaveLength(1);
    expect(value.result.outputIds).toHaveLength(1);
    expect(value.result.outputIds[0]).toMatch(UUID_RE);
    expect(repository.size).toBe(1);
  });

  it('rejects malformed payloads with INVALID_ARGUMENT and writes nothing', () => {
    const { handler, repository } = newRig();

    const missingReason = baseRequest();
    Reflect.deleteProperty(missingReason, 'reason');
    const missingReasonResult = handler(missingReason);
    expect(missingReasonResult.ok).toBe(false);
    if (!missingReasonResult.ok) {
      expect(missingReasonResult.error.code).toBe('INVALID_ARGUMENT');
      expect(missingReasonResult.error.field).toBe('request.reason');
    }

    const wrongVersion = baseRequest();
    wrongVersion['schemaVersion'] = 'u21-material-conversion.design.2';
    const wrongVersionResult = handler(wrongVersion);
    expect(wrongVersionResult.ok).toBe(false);
    if (!wrongVersionResult.ok) {
      expect(wrongVersionResult.error.code).toBe('INVALID_ARGUMENT');
      expect(wrongVersionResult.error.field).toBe('request.schemaVersion');
    }

    const badBatchId = baseRequest();
    badBatchId['batchId'] = 'not-a-uuid';
    const badBatchIdResult = handler(badBatchId);
    expect(badBatchIdResult.ok).toBe(false);
    if (!badBatchIdResult.ok) {
      expect(badBatchIdResult.error.field).toBe('request.batchId');
    }

    const unknownKey = baseRequest();
    unknownKey['unexpected'] = true;
    const unknownKeyResult = handler(unknownKey);
    expect(unknownKeyResult.ok).toBe(false);
    if (!unknownKeyResult.ok) {
      expect(unknownKeyResult.error.field).toBe('request.unexpected');
    }

    const emptyAllocations = baseRequest();
    emptyAllocations['allocations'] = [];
    const emptyAllocationsResult = handler(emptyAllocations);
    expect(emptyAllocationsResult.ok).toBe(false);
    if (!emptyAllocationsResult.ok) {
      expect(emptyAllocationsResult.error.field).toBe('request.allocations');
    }

    const tooManyAllocations = baseRequest();
    tooManyAllocations['allocations'] = Array.from({ length: 501 }, (_unused, index) => ({
      inputId: IDS.inputA,
      quantity: { amount: index, unit: 'kg' },
    }));
    const tooManyResult = handler(tooManyAllocations);
    expect(tooManyResult.ok).toBe(false);
    if (!tooManyResult.ok) {
      expect(tooManyResult.error.field).toBe('request.allocations');
    }

    const badOutputKind = baseRequest();
    (badOutputKind['receiptMode'] as Record<string, unknown>)['outputKind'] = 'excellent';
    const badOutputKindResult = handler(badOutputKind);
    expect(badOutputKindResult.ok).toBe(false);
    if (!badOutputKindResult.ok) {
      expect(badOutputKindResult.error.field).toBe('request.receiptMode.outputKind');
    }

    const missingPlan = baseRequest();
    Reflect.deleteProperty(missingPlan['receiptMode'] as Record<string, unknown>, 'stockReceiptPlan');
    const missingPlanResult = handler(missingPlan);
    expect(missingPlanResult.ok).toBe(false);
    if (!missingPlanResult.ok) {
      expect(missingPlanResult.error.field).toBe('request.receiptMode.stockReceiptPlan');
    }

    expect(handler(null).ok).toBe(false);
    expect(handler([]).ok).toBe(false);
    expect(repository.size).toBe(0);
  });

  it('is idempotent on identical resubmission and rejects key reuse', () => {
    const { handler, repository } = newRig();

    const first = expectSuccess(handler(baseRequest()));
    const second = expectSuccess(handler(baseRequest()));

    expect(second).toEqual(first);
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(second.replayed).toBe(false);
    expect(repository.size).toBe(1);

    const conflicting = baseRequest();
    conflicting['reason'] = 'a different reason for the same idempotency key';
    const conflictResult = handler(conflicting);
    expect(conflictResult.ok).toBe(false);
    if (!conflictResult.ok) {
      expect(conflictResult.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(conflictResult.error.field).toBe('idempotencyKey');
    }
    expect(repository.size).toBe(1);
  });

  it('exposes a deterministic validator and deterministic identifiers', () => {
    const request = validateReceiveOutputRequest(baseRequest());
    expect(request.schemaVersion).toBe(SCHEMA_VERSION);
    expect(request.receiptMode.kind).toBe('create_actual');
    expect(request.allocations).toHaveLength(2);

    expect(() => validateReceiveOutputRequest({})).toThrowError(/request\.schemaVersion/);

    const a = deterministicUuid('seed-a');
    const b = deterministicUuid('seed-a');
    const c = deterministicUuid('seed-b');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(UUID_RE);
  });
});
