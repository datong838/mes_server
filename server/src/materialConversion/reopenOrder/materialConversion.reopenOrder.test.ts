import { describe, expect, it } from 'vitest';

import {
  ERROR_CODES,
  createInMemoryReopenOrderRepo,
  reopenOrder,
  type HandlerFailure,
  type HandlerResult,
  type ReopenOrderHandlerDeps,
  type ReopenOrderResponse,
} from './materialConversion.reopenOrder.handler.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const APPROVAL_BINDING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const POLICY_REVISION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SOURCE_CONTEXT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CLOSED_RESOLUTION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const IMPACT_ASSESSMENT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const CONVERSION_ORDER_ID = '11111111-1111-4111-8111-111111111111';
const SUBCONTRACT_ORDER_ID = '22222222-2222-4222-8222-222222222222';
const INPUT_ID = '33333333-3333-4333-8333-333333333333';
const INVENTORY_TXN_ID = '44444444-4444-4444-8444-444444444444';
const ARCHIVE_ID = '55555555-5555-4555-8555-555555555555';

function makeDeps(): ReopenOrderHandlerDeps {
  let counter = 0;
  return {
    repo: createInMemoryReopenOrderRepo(),
    clock: () => new Date('2024-05-01T08:30:00.000Z'),
    newId: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${counter.toString().padStart(12, '0')}`;
    },
  };
}

function validRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-material-conversion.design.1',
    idempotencyKey: 'idem-reopen-0001',
    approvalBindingId: APPROVAL_BINDING_ID,
    policyRevisionId: POLICY_REVISION_ID,
    sourceContext: { documentId: SOURCE_CONTEXT_ID, kind: 'source-context' },
    reason: 'reopen after variance investigation',
    conversionOrder: {
      conversionOrderId: CONVERSION_ORDER_ID,
      subcontractOrderId: SUBCONTRACT_ORDER_ID,
      rootVersion: '3',
      state: 'closed',
      batchId: null,
      inputIds: [INPUT_ID],
      outputIds: [],
      attributionIds: [],
      lossIds: [],
      subcontractReceiptIds: [],
      sourceAllocationIds: [],
      inventoryTxnIds: [INVENTORY_TXN_ID],
      reconciliationArchive: { documentId: ARCHIVE_ID, kind: 'reconciliation-archive' },
    },
    closedResolutionId: CLOSED_RESOLUTION_ID,
    impactAssessment: { documentId: IMPACT_ASSESSMENT_ID, kind: 'impact-assessment' },
  };
}

function expectSuccess(result: HandlerResult<ReopenOrderResponse>): ReopenOrderResponse {
  if (!result.ok) {
    throw new Error(`expected success but got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function expectFailure(result: HandlerResult<ReopenOrderResponse>): HandlerFailure {
  if (result.ok) {
    throw new Error('expected failure but the call succeeded');
  }
  return result;
}

describe('materialConversion.reopenOrder', () => {
  it('reopens a closed conversion order and returns a contract shaped receipt', async () => {
    const deps = makeDeps();

    const response = expectSuccess(await reopenOrder(deps, validRequest()));

    expect(response.schemaVersion).toBe('u21-material-conversion.design.1');
    expect(response.replayed).toBe(false);
    expect(response.receiptId).toMatch(UUID_RE);
    expect(response.snapshotId).toMatch(UUID_RE);
    expect(response.completedAt).toBe('2024-05-01T08:30:00.000Z');

    expect(response.result.state).toBe('open');
    expect(response.result.conversionOrderId).toBe(CONVERSION_ORDER_ID);
    expect(response.result.subcontractOrderId).toBe(SUBCONTRACT_ORDER_ID);
    expect(response.result.rootVersion).toBe('3');
    expect(response.result.resolutionId).toBe(CLOSED_RESOLUTION_ID);
    expect(response.result.batchId).toBeNull();
    expect(response.result.inputIds).toEqual([INPUT_ID]);
    expect(response.result.inventoryTxnIds).toEqual([INVENTORY_TXN_ID]);
    expect(response.result.reconciliationArchive).toEqual({
      documentId: ARCHIVE_ID,
      kind: 'reconciliation-archive',
    });
    expect(response.result.qualificationGranted).toBe(false);
    expect(response.result.financialPaymentRequested).toBe(false);
    expect(response.result.externalActuationRequested).toBe(false);

    expect(await deps.repo.count()).toBe(1);
  });

  it('derives deterministic defaults for optional observed fields', async () => {
    const deps = makeDeps();
    const request = validRequest();
    request.conversionOrder = { conversionOrderId: CONVERSION_ORDER_ID };

    const response = expectSuccess(await reopenOrder(deps, request));

    expect(response.result.subcontractOrderId).toMatch(UUID_RE);
    expect(response.result.rootVersion).toBe('1');
    expect(response.result.batchId).toBeNull();
    expect(response.result.inputIds).toEqual([]);
    expect(response.result.outputIds).toEqual([]);
    expect(response.result.reconciliationArchive).toMatchObject({ kind: 'reconciliation-archive' });
  });

  it('rejects invalid payloads with a stable error code and path', async () => {
    const deps = makeDeps();

    const missingReason = validRequest();
    delete missingReason.reason;
    const missingReasonResult = expectFailure(await reopenOrder(deps, missingReason));
    expect(missingReasonResult.error.code).toBe(ERROR_CODES.invalidRequest);
    expect(missingReasonResult.error.details?.path).toBe('$.reason');

    const badUuid = validRequest();
    badUuid.approvalBindingId = 'not-a-uuid';
    const badUuidResult = expectFailure(await reopenOrder(deps, badUuid));
    expect(badUuidResult.error.code).toBe(ERROR_CODES.invalidRequest);
    expect(badUuidResult.error.details?.path).toBe('$.approvalBindingId');

    const unknownProperty = validRequest();
    unknownProperty.unexpected = true;
    const unknownPropertyResult = expectFailure(await reopenOrder(deps, unknownProperty));
    expect(unknownPropertyResult.error.code).toBe(ERROR_CODES.invalidRequest);
    expect(unknownPropertyResult.error.details?.path).toBe('$.unexpected');

    const blankKey = validRequest();
    blankKey.idempotencyKey = '';
    const blankKeyResult = expectFailure(await reopenOrder(deps, blankKey));
    expect(blankKeyResult.error.code).toBe(ERROR_CODES.invalidRequest);
    expect(blankKeyResult.error.details?.path).toBe('$.idempotencyKey');

    const notAnObject = expectFailure(await reopenOrder(deps, null));
    expect(notAnObject.error.code).toBe(ERROR_CODES.invalidRequest);

    expect(await deps.repo.count()).toBe(0);
  });

  it('replays the original receipt for a duplicate submission (idempotent)', async () => {
    const deps = makeDeps();

    const first = expectSuccess(await reopenOrder(deps, validRequest()));
    const second = expectSuccess(await reopenOrder(deps, validRequest()));

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(second.completedAt).toBe(first.completedAt);
    expect(second.replayed).toBe(false);
    expect(second.result).toEqual(first.result);
    expect(await deps.repo.count()).toBe(1);
  });

  it('rejects a reused idempotency key carrying a different payload', async () => {
    const deps = makeDeps();

    expectSuccess(await reopenOrder(deps, validRequest()));

    const conflicting = validRequest();
    conflicting.reason = 'a completely different reopen reason';
    const failure = expectFailure(await reopenOrder(deps, conflicting));

    expect(failure.error.code).toBe(ERROR_CODES.idempotencyConflict);
    expect(failure.error.details?.idempotencyKey).toBe('idem-reopen-0001');
    expect(await deps.repo.count()).toBe(1);
  });
});
