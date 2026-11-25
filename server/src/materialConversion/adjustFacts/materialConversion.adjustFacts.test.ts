import { describe, expect, it } from "vitest";
import {
  MaterialConversionError,
  SCHEMA_VERSION,
  createAdjustFactsHandler,
} from "./materialConversion.adjustFacts.handler.js";
import type {
  AdjustFactsRequest,
  MaterialConversionErrorCode,
} from "./materialConversion.adjustFacts.handler.js";

const UUID = {
  approval: "11111111-1111-4111-8111-111111111111",
  policy: "22222222-2222-4222-8222-222222222222",
  doc: "33333333-3333-4333-8333-333333333333",
  evidence: "44444444-4444-4444-8444-444444444444",
  order: "55555555-5555-4555-8555-555555555555",
  subcontract: "66666666-6666-4666-8666-666666666666",
  batch: "77777777-7777-4777-8777-777777777777",
  input: "88888888-8888-4888-8888-888888888888",
  txn: "99999999-9999-4999-8999-999999999999",
  attribution: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
} as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function baseRequest(): AdjustFactsRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: "idem-key-001",
    approvalBindingId: UUID.approval,
    policyRevisionId: UUID.policy,
    sourceContext: { documentId: UUID.doc, documentType: "material-conversion-source" },
    reason: "release unprocessed input after authorized rework",
    conversionOrder: {
      conversionOrderId: UUID.order,
      subcontractOrderId: UUID.subcontract,
      rootVersion: "7",
      state: "open",
      batchId: UUID.batch,
      inputIds: [UUID.input],
      outputIds: [],
      attributionIds: [],
      lossIds: [],
      subcontractReceiptIds: [],
      sourceAllocationIds: [],
      inventoryTxnIds: [UUID.txn],
    },
    batchId: UUID.batch,
    adjustment: {
      kind: "release_unprocessed_input",
      originalInputId: UUID.input,
      quantity: { value: "2.5", unit: "kg" },
      physicalEvidence: { documentId: UUID.evidence, documentType: "physical-evidence" },
    },
  };
}

function deterministicDeps(): { now: () => Date; newId: () => string } {
  let sequence = 0;
  return {
    now: () => new Date("2025-01-02T03:04:05.000Z"),
    newId: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
  };
}

function expectCode(fn: () => unknown, code: MaterialConversionErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(MaterialConversionError);
  expect((caught as MaterialConversionError).code).toBe(code);
}

describe("materialConversion.adjustFacts", () => {
  it("returns the contract-shaped receipt for a valid adjustment", () => {
    const handler = createAdjustFactsHandler(deterministicDeps());
    const response = handler(baseRequest());

    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.replayed).toBe(false);
    expect(response.receiptId).toMatch(UUID_PATTERN);
    expect(response.snapshotId).toMatch(UUID_PATTERN);
    expect(response.completedAt).toBe("2025-01-02T03:04:05.000Z");
    expect(response.result.conversionOrderId).toBe(UUID.order);
    expect(response.result.subcontractOrderId).toBe(UUID.subcontract);
    expect(response.result.rootVersion).toBe("7");
    expect(response.result.state).toBe("open");
    expect(response.result.batchId).toBe(UUID.batch);
    expect(response.result.resolutionId).toMatch(UUID_PATTERN);
    expect(response.result.inputIds).toEqual([UUID.input]);
    expect(response.result.inventoryTxnIds).toEqual([UUID.txn]);
    expect(response.result.reconciliationArchive).toEqual({
      documentId: UUID.evidence,
      documentType: "physical-evidence",
    });
    expect(response.result.qualificationGranted).toBe(false);
    expect(response.result.financialPaymentRequested).toBe(false);
    expect(response.result.externalActuationRequested).toBe(false);
  });

  it("rejects invalid payloads with INVALID_ARGUMENT", () => {
    const handler = createAdjustFactsHandler(deterministicDeps());

    expectCode(
      () => handler({ ...baseRequest(), schemaVersion: "unsupported-version" }),
      "INVALID_ARGUMENT",
    );
    expectCode(() => handler({ ...baseRequest(), reason: "" }), "INVALID_ARGUMENT");
    expectCode(
      () => handler({ ...baseRequest(), unexpectedProperty: true }),
      "INVALID_ARGUMENT",
    );
    expectCode(
      () =>
        handler({
          ...baseRequest(),
          adjustment: {
            kind: "reverse_attribution",
            originalAttributionId: UUID.attribution,
            nativeInputQuantity: "0",
            balanceInputQuantity: "1.25",
            balanceOutputQuantity: "1.25",
            approvedCorrection: { documentId: UUID.doc },
          },
        }),
      "INVALID_ARGUMENT",
    );
  });

  it("replays the stored receipt for a duplicate idempotency key", () => {
    const store = new Map();
    const handler = createAdjustFactsHandler({ ...deterministicDeps(), store });
    const request = baseRequest();

    const first = handler(request);
    const second = handler(request);

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(second.result).toEqual(first.result);
    expect(store.size).toBe(1);
  });

  it("rejects a duplicate idempotency key reused with a different payload", () => {
    const handler = createAdjustFactsHandler(deterministicDeps());
    handler(baseRequest());

    expectCode(
      () => handler({ ...baseRequest(), reason: "a different reason for the same key" }),
      "IDEMPOTENCY_CONFLICT",
    );
  });
});
