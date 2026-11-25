import { beforeEach, describe, expect, it } from "vitest";

import {
  BillReceptionErrorCode,
  COMMAND_CODE,
  PROFILE_CODE,
  SCHEMA_VERSION,
  getBillReceptionDraftById,
  getBillReceptionDraftCount,
  handleBillReceptionCreateDraft,
  resetBillReceptionCreateDraftStore,
  type BillReceptionCreateDraftDeps,
} from "./bill.reception.createDraft.handler.js";

function sequentialUuidFactory(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    const tail = counter.toString(16).padStart(12, "0");
    return `00000000-0000-4000-8000-${tail}`;
  };
}

function buildDeps(isoNow = "2024-05-01T00:00:00.000Z"): BillReceptionCreateDraftDeps {
  const newId = sequentialUuidFactory();
  return {
    now: () => new Date(isoNow),
    newId,
  };
}

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    schemaVersion: SCHEMA_VERSION,
    commandCode: COMMAND_CODE,
    profileCode: PROFILE_CODE,
    idempotencyKey: "idem-0001",
    business: {
      businessDate: "2024-05-01",
      reason: "创建收货草稿",
      payload: {
        createKey: "create-0001",
        body: { warehouseId: "WH-01", lines: [{ sku: "SKU-1", qty: 3 }] },
      },
    },
    businessIntent: { documentId: "BI-0001" },
    currentSource: { documentId: "SRC-0001" },
    preparedGuard: { documentId: "PG-0001" },
    approvalBinding: null,
  };
  return { ...base, ...overrides };
}

beforeEach(() => {
  resetBillReceptionCreateDraftStore();
});

describe("bill.reception.createDraft", () => {
  it("正常路径：创建收货草稿并返回符合契约的 completed 响应", () => {
    const deps = buildDeps();
    const outcome = handleBillReceptionCreateDraft(baseRequest(), deps);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      throw new Error(`expected success, got ${JSON.stringify(outcome.error)}`);
    }

    expect(outcome.status).toBe(200);
    expect(outcome.value.schemaVersion).toBe(SCHEMA_VERSION);
    expect(outcome.value.commandCode).toBe(COMMAND_CODE);
    expect(outcome.value.profileCode).toBe(PROFILE_CODE);
    expect(outcome.value.status).toBe("completed");
    expect(outcome.value.idempotencyKey).toBe("idem-0001");
    expect(outcome.value.requestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(outcome.value.completedAt).toBe("2024-05-01T00:00:00.000Z");
    expect(outcome.value.actualReceiptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(outcome.value.result.kind).toBe("reception_draft_created");
    expect(outcome.value.result.draftVersion).toBe("1");
    expect(outcome.value.result.formalBillCreated).toBe(false);
    expect(getBillReceptionDraftCount()).toBe(1);

    const stored = getBillReceptionDraftById(outcome.value.result.draftId);
    expect(stored).toBeDefined();
    expect(stored?.createKey).toBe("create-0001");
    expect(stored?.businessDate).toBe("2024-05-01");
    expect(stored?.requestDigest).toBe(outcome.value.requestDigest);
  });

  it("参数非法：缺少 reason、日期非法、出现未声明字段时返回 400 校验错误", () => {
    const missingReason = baseRequest({
      business: {
        businessDate: "2024-05-01",
        payload: { createKey: "create-0002", body: {} },
      },
    });
    const badDate = baseRequest({
      business: {
        businessDate: "2024-13-40",
        reason: "日期非法",
        payload: { createKey: "create-0003", body: {} },
      },
    });
    const unexpectedField = baseRequest({ extraTopLevel: true });
    const badApprovalBinding = baseRequest({
      approvalBinding: {
        id: "not-a-uuid",
        contentSchemaRevisionId: "00000000-0000-4000-8000-000000000001",
        contentDigest: "NOT-A-DIGEST",
      },
    });

    const cases: Array<{ label: string; payload: unknown }> = [
      { label: "missing-reason", payload: missingReason },
      { label: "bad-date", payload: badDate },
      { label: "unexpected-field", payload: unexpectedField },
      { label: "bad-approval-binding", payload: badApprovalBinding },
      { label: "not-an-object", payload: null },
    ];

    for (const testCase of cases) {
      const outcome = handleBillReceptionCreateDraft(testCase.payload, buildDeps());
      expect(outcome.ok, testCase.label).toBe(false);
      if (outcome.ok) {
        throw new Error(`expected failure for ${testCase.label}`);
      }
      expect(outcome.status, testCase.label).toBe(400);
      expect(outcome.error.code, testCase.label).toBe(BillReceptionErrorCode.InvalidRequest);
      expect(outcome.error.issues.length, testCase.label).toBeGreaterThan(0);
    }

    expect(getBillReceptionDraftCount()).toBe(0);
  });

  it("重复提交（幂等）：同一 idempotencyKey 与同一请求体重放返回相同草稿且不重复落库", () => {
    const depsFirst = buildDeps("2024-05-01T00:00:00.000Z");
    const first = handleBillReceptionCreateDraft(baseRequest(), depsFirst);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error("first call must succeed");
    }

    const depsReplay = buildDeps("2024-05-02T09:30:00.000Z");
    const replay = handleBillReceptionCreateDraft(baseRequest(), depsReplay);
    expect(replay.ok).toBe(true);
    if (!replay.ok) {
      throw new Error("replay call must succeed");
    }

    expect(replay.value.result.draftId).toBe(first.value.result.draftId);
    expect(replay.value.result.draftRevisionId).toBe(first.value.result.draftRevisionId);
    expect(replay.value.actualReceiptId).toBe(first.value.actualReceiptId);
    expect(replay.value.requestDigest).toBe(first.value.requestDigest);
    expect(replay.value.completedAt).toBe(first.value.completedAt);
    expect(getBillReceptionDraftCount()).toBe(1);
  });

  it("重复提交（幂等冲突）：同一 idempotencyKey 携带不同请求体时返回 409", () => {
    const first = handleBillReceptionCreateDraft(baseRequest(), buildDeps());
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error("first call must succeed");
    }

    const conflicting = baseRequest({
      business: {
        businessDate: "2024-05-01",
        reason: "篡改后的原因",
        payload: { createKey: "create-0001", body: { warehouseId: "WH-99", lines: [] } },
      },
    });

    const second = handleBillReceptionCreateDraft(conflicting, buildDeps());
    expect(second.ok).toBe(false);
    if (second.ok) {
      throw new Error("conflicting replay must fail");
    }
    expect(second.status).toBe(409);
    expect(second.error.code).toBe(BillReceptionErrorCode.IdempotencyConflict);
    expect(getBillReceptionDraftCount()).toBe(1);
  });

  it("业务唯一键冲突：不同 idempotencyKey 复用同一 createKey 时返回 409", () => {
    const first = handleBillReceptionCreateDraft(baseRequest(), buildDeps());
    expect(first.ok).toBe(true);

    const reused = baseRequest({ idempotencyKey: "idem-0002" });
    const second = handleBillReceptionCreateDraft(reused, buildDeps());
    expect(second.ok).toBe(false);
    if (second.ok) {
      throw new Error("createKey reuse must fail");
    }
    expect(second.status).toBe(409);
    expect(second.error.code).toBe(BillReceptionErrorCode.CreateKeyConflict);
    expect(getBillReceptionDraftCount()).toBe(1);
  });
});
