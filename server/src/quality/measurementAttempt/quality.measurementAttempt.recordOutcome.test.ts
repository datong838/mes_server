import { describe, expect, it } from "vitest";
import {
  COMMAND_CODE,
  QualityCommandError,
  SCHEMA_VERSION,
  createRecordOutcomeHandler,
} from "./quality.measurementAttempt.recordOutcome.handler.js";

const RECEIPT_ID = "1f0a1d2c-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
const ATTEMPT_CONTROL_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PIECE_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const IDEMPOTENCY_KEY = "idem-attempt-0001";

const clock = { now: () => new Date("2024-05-01T08:30:00.000Z") };
const ids = { uuid: () => RECEIPT_ID };

const baseRequest = {
  schemaVersion: SCHEMA_VERSION,
  idempotencyKey: IDEMPOTENCY_KEY,
  businessDate: "2024-05-01",
  reason: "现场实际状态回执：样片已消耗",
  payload: {
    attemptControl: { id: ATTEMPT_CONTROL_ID, expectedVersion: "7" },
    sourceInputRevisionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    actualStateOperatorId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    pieceEffects: [
      {
        attemptPieceId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        pieceId: PIECE_ID,
        previousOutcome: { id: "ffffffff-ffff-4fff-8fff-ffffffffffff", revisionNo: 3 },
        physicalEffect: "consumed",
        startedAt: "2024-05-01T08:00:00.000000Z",
        finishedAt: "2024-05-01T08:20:00.000000Z",
        observedAt: "2024-05-01T08:25:00.000000Z",
        actors: {
          actualReporterId: "99999999-9999-4999-8999-999999999999",
          actualOperatorId: null,
          operatorIdentityState: "unknown",
        },
      },
    ],
  },
};

type MutableRequest = Record<string, unknown>;

function cloneRequest(): MutableRequest {
  return JSON.parse(JSON.stringify(baseRequest)) as MutableRequest;
}

function payloadOf(request: MutableRequest): Record<string, unknown> {
  return request["payload"] as Record<string, unknown>;
}

function catchQualityError(run: () => unknown): QualityCommandError {
  try {
    run();
  } catch (error) {
    if (error instanceof QualityCommandError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected QualityCommandError, but the handler succeeded");
}

describe("quality.measurementAttempt.recordOutcome", () => {
  it("正常路径：记录实际结果并返回 completed 回执与 CAS 版本推进", () => {
    const handler = createRecordOutcomeHandler({ clock, ids });
    const response = handler.handle(cloneRequest());

    expect(response.status).toBe("completed");
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe("measurement_outcome_recorded");
    expect(response.receipt.idempotencyKey).toBe(IDEMPOTENCY_KEY);
    expect(response.receipt.receiptId).toBe(RECEIPT_ID);
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(response.receipt.completedAt).toBe("2024-05-01T08:30:00.000000Z");
    expect(response.receipt.affectedObjects).toHaveLength(2);

    const attemptControl = response.receipt.affectedObjects.find(
      (item) => item.objectType === "quality_measurement_attempt_control",
    );
    expect(attemptControl?.objectId).toBe(ATTEMPT_CONTROL_ID);
    expect(attemptControl?.revisionRef).toEqual({ kind: "cas", committedVersion: "8" });

    const pieceControl = response.receipt.affectedObjects.find(
      (item) => item.objectType === "quality_sample_piece_control",
    );
    expect(pieceControl?.objectId).toBe(PIECE_ID);
    expect(pieceControl?.revisionRef).toEqual({ kind: "cas", committedVersion: "4" });

    expect(response.result.attempt.version).toBe("8");
    expect(response.result.pieces).toHaveLength(1);
    expect(response.result.pieces[0]?.physicalEffect).toBe("consumed");
    expect(handler.store.readAttemptVersion(ATTEMPT_CONTROL_ID)).toBe("8");
  });

  it("参数非法：缺字段 / 非 UUID / 非法版本号 / 空样片效果均被拒绝", () => {
    const handler = createRecordOutcomeHandler({ clock, ids });

    const missingReason = cloneRequest();
    delete missingReason["reason"];
    const reasonError = catchQualityError(() => handler.handle(missingReason));
    expect(reasonError.code).toBe("INVALID_ARGUMENT");
    expect(reasonError.details["field"]).toBe("reason");

    const badSchemaVersion = cloneRequest();
    badSchemaVersion["schemaVersion"] = "u21-physical-sampling.2";
    expect(catchQualityError(() => handler.handle(badSchemaVersion)).code).toBe("INVALID_ARGUMENT");

    const badId = cloneRequest();
    payloadOf(badId)["attemptControl"] = { id: "not-a-uuid", expectedVersion: "7" };
    expect(catchQualityError(() => handler.handle(badId)).code).toBe("INVALID_ARGUMENT");

    const badVersion = cloneRequest();
    payloadOf(badVersion)["attemptControl"] = { id: ATTEMPT_CONTROL_ID, expectedVersion: "0" };
    const versionError = catchQualityError(() => handler.handle(badVersion));
    expect(versionError.code).toBe("INVALID_ARGUMENT");
    expect(versionError.details["field"]).toBe("payload.attemptControl.expectedVersion");

    const emptyPieces = cloneRequest();
    payloadOf(emptyPieces)["pieceEffects"] = [];
    expect(catchQualityError(() => handler.handle(emptyPieces)).code).toBe("INVALID_ARGUMENT");

    const badEffect = cloneRequest();
    const effects = payloadOf(badEffect)["pieceEffects"] as Array<Record<string, unknown>>;
    const firstEffect = effects[0] ?? {};
    effects[0] = { ...firstEffect, physicalEffect: "vaporized" };
    expect(catchQualityError(() => handler.handle(badEffect)).code).toBe("INVALID_ARGUMENT");
  });

  it("幂等：同一 idempotencyKey 重复提交返回同一回执并标记 replayed", () => {
    const handler = createRecordOutcomeHandler({ clock, ids });
    const first = handler.handle(cloneRequest());
    const second = handler.handle(cloneRequest());

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);
  });

  it("幂等冲突：同一 idempotencyKey 携带不同业务载荷被拒绝", () => {
    const handler = createRecordOutcomeHandler({ clock, ids });
    handler.handle(cloneRequest());

    const mutated = cloneRequest();
    mutated["reason"] = "另一个完全不同的理由";
    const error = catchQualityError(() => handler.handle(mutated));
    expect(error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(error.details["idempotencyKey"]).toBe(IDEMPOTENCY_KEY);
  });

  it("CAS 冲突：不同 idempotencyKey 但 expectedVersion 已过期时拒绝", () => {
    const handler = createRecordOutcomeHandler({ clock, ids });
    handler.handle(cloneRequest());

    const stale = cloneRequest();
    stale["idempotencyKey"] = "idem-attempt-0002";
    const error = catchQualityError(() => handler.handle(stale));
    expect(error.code).toBe("VERSION_CONFLICT");
    expect(error.details["actualVersion"]).toBe("8");
    expect(error.details["expectedVersion"]).toBe("7");
  });
});
