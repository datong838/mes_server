import { beforeEach, describe, expect, it } from "vitest";
import {
  ACTION_VARIANT_KEY,
  COMMAND_CODE,
  RestrictPieceReleaseStore,
  SCHEMA_VERSION,
  handleRestrictPieceRelease,
} from "./quality.restrictPieceRelease.handler.js";
import type { HandlerDeps } from "./quality.restrictPieceRelease.handler.js";

function baseRequest(): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    actionVariantKey: ACTION_VARIANT_KEY,
    commandCode: COMMAND_CODE,
    idempotencyKey: "idem-0001",
    business: {
      pieceId: "P-1001",
      pieceCode: "PC-1001-A",
      restrictionType: "QUALITY_HOLD",
      restrictionReason: "dimensional out of tolerance",
      operatorId: "U-77",
      remark: "detected at final inspection",
      occurredAt: "2024-04-30T10:00:00.000Z",
    },
  };
}

let store: RestrictPieceReleaseStore;
let sequence: number;
let deps: HandlerDeps;

beforeEach(() => {
  store = new RestrictPieceReleaseStore();
  sequence = 0;
  deps = {
    store,
    now: () => new Date("2024-05-01T00:00:00.000Z"),
    newRestrictionId: () => {
      sequence += 1;
      return `RST-${sequence}`;
    },
  };
});

describe("quality.restrictPieceRelease", () => {
  it("restricts the piece release on the happy path", () => {
    const result = handleRestrictPieceRelease(baseRequest(), deps);

    if (!result.ok) {
      throw new Error(`expected success, got ${JSON.stringify(result.body)}`);
    }

    expect(result.status).toBe(200);
    expect(result.body.code).toBe("OK");
    expect(result.body.schemaVersion).toBe(SCHEMA_VERSION);
    expect(result.body.commandCode).toBe(COMMAND_CODE);
    expect(result.body.data.restrictionId).toBe("RST-1");
    expect(result.body.data.releaseStatus).toBe("RESTRICTED");
    expect(result.body.data.pieceId).toBe("P-1001");
    expect(result.body.data.pieceCode).toBe("PC-1001-A");
    expect(result.body.data.restrictionType).toBe("QUALITY_HOLD");
    expect(result.body.data.idempotencyKey).toBe("idem-0001");
    expect(result.body.data.restrictedAt).toBe("2024-05-01T00:00:00.000Z");
    expect(result.body.data.occurredAt).toBe("2024-04-30T10:00:00.000Z");

    const persisted = store.getPieceRestriction("P-1001");
    expect(persisted).toBeDefined();
    expect(persisted?.restrictionId).toBe("RST-1");
    expect(sequence).toBe(1);
  });

  it("rejects an invalid payload with VALIDATION_ERROR", () => {
    const request = baseRequest();
    delete request["idempotencyKey"];
    const business = request["business"] as Record<string, unknown>;
    business["pieceId"] = "   ";
    business["restrictionType"] = "NOT_A_TYPE";

    const result = handleRestrictPieceRelease(request, deps);

    if (result.ok) {
      throw new Error("expected a validation failure");
    }

    expect(result.status).toBe(400);
    expect(result.body.code).toBe("VALIDATION_ERROR");
    const joined = result.body.details.join(" | ");
    expect(joined).toContain("idempotencyKey");
    expect(joined).toContain("business.pieceId");
    expect(joined).toContain("business.restrictionType");
    expect(store.getPieceRestriction("P-1001")).toBeUndefined();
    expect(sequence).toBe(0);
  });

  it("rejects requests whose frozen constants do not match the contract", () => {
    const request = baseRequest();
    request["schemaVersion"] = "mes.piece-logical.design.441.9";
    request["commandCode"] = "quality.otherCommand";

    const result = handleRestrictPieceRelease(request, deps);

    if (result.ok) {
      throw new Error("expected a validation failure");
    }

    expect(result.status).toBe(400);
    expect(result.body.code).toBe("VALIDATION_ERROR");
    const joined = result.body.details.join(" | ");
    expect(joined).toContain("schemaVersion");
    expect(joined).toContain("commandCode");
  });

  it("rejects unexpected business fields", () => {
    const request = baseRequest();
    const business = request["business"] as Record<string, unknown>;
    business["legacyFlag"] = true;

    const result = handleRestrictPieceRelease(request, deps);

    if (result.ok) {
      throw new Error("expected a validation failure");
    }

    expect(result.status).toBe(400);
    expect(result.body.code).toBe("VALIDATION_ERROR");
    expect(result.body.details.join(" | ")).toContain("unexpected business field: legacyFlag");
  });

  it("returns the same result for a repeated idempotent submission", () => {
    const first = handleRestrictPieceRelease(baseRequest(), deps);
    const second = handleRestrictPieceRelease(baseRequest(), deps);

    if (!first.ok || !second.ok) {
      throw new Error("expected both submissions to succeed");
    }

    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(second.body.data.restrictionId).toBe("RST-1");
    expect(sequence).toBe(1);
  });

  it("rejects idempotency key reuse with a different payload", () => {
    const first = handleRestrictPieceRelease(baseRequest(), deps);
    if (!first.ok) {
      throw new Error(`expected success, got ${JSON.stringify(first.body)}`);
    }

    const conflicting = baseRequest();
    const business = conflicting["business"] as Record<string, unknown>;
    business["restrictionReason"] = "another reason";

    const second = handleRestrictPieceRelease(conflicting, deps);

    if (second.ok) {
      throw new Error("expected an idempotency conflict");
    }

    expect(second.status).toBe(409);
    expect(second.body.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(second.body.details).toEqual(["idem-0001"]);
  });

  it("rejects a second restriction for the same piece with a new idempotency key", () => {
    const first = handleRestrictPieceRelease(baseRequest(), deps);
    if (!first.ok) {
      throw new Error(`expected success, got ${JSON.stringify(first.body)}`);
    }

    const second = baseRequest();
    second["idempotencyKey"] = "idem-0002";

    const result = handleRestrictPieceRelease(second, deps);

    if (result.ok) {
      throw new Error("expected a state conflict");
    }

    expect(result.status).toBe(409);
    expect(result.body.code).toBe("STATE_CONFLICT");
    expect(result.body.details).toEqual(["RST-1"]);
    expect(sequence).toBe(1);
  });
});
