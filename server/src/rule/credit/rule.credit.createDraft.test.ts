import { describe, expect, it } from "vitest";

import {
  COMMAND_CODE,
  RuleCreditCreateDraftError,
  createInMemoryCreditDraftRepository,
  createRuleCreditCreateDraftHandler,
  type RuleCreditCreateDraftResponse,
} from "./rule.credit.createDraft.handler.js";

const RULE_ID = "3f1a0b2c-1111-4a2b-9c3d-000000000001";
const LEGAL_ENTITY_ID = "3f1a0b2c-2222-4a2b-9c3d-000000000002";
const PARTNER_ID = "3f1a0b2c-3333-4a2b-9c3d-000000000003";
const FIXED_NOW = new Date("2025-01-15T08:30:00.123Z");

function baseRequest(): Record<string, unknown> {
  return {
    schemaVersion: "u21-native-rule-authoring.2",
    idempotencyKey: "idem-credit-draft-0001",
    businessDate: "2025-01-15",
    reason: "新增 credit 原生规则草稿",
    payload: {
      parameterFamily: "credit",
      definition: { id: RULE_ID, expectedVersion: "1" },
      parameters: {
        currencyCode: "CNY",
        limitAmount: "1500000.000000",
        aggregation: "group",
        exposureBasis: "combined_deduplicated",
        paymentTermsDays: 60,
        exceptionMaximumDays: 15,
      },
      scope: {
        legalEntityIds: [LEGAL_ENTITY_ID],
        siteIds: [],
        itemIds: [],
        partnerIds: [PARTNER_ID],
      },
    },
  };
}

function newHandler(): (input: unknown) => Promise<RuleCreditCreateDraftResponse> {
  return createRuleCreditCreateDraftHandler({
    repository: createInMemoryCreditDraftRepository(),
    now: () => FIXED_NOW,
  });
}

function payloadOf(request: Record<string, unknown>): Record<string, unknown> {
  const payload = request["payload"];
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new Error("payload 缺失");
  }
  return payload as Record<string, unknown>;
}

function parametersOf(request: Record<string, unknown>): Record<string, unknown> {
  const payload = payloadOf(request);
  const parameters = payload["parameters"];
  if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) {
    throw new Error("parameters 缺失");
  }
  return parameters as Record<string, unknown>;
}

function definitionOf(request: Record<string, unknown>): Record<string, unknown> {
  const payload = payloadOf(request);
  const definition = payload["definition"];
  if (typeof definition !== "object" || definition === null || Array.isArray(definition)) {
    throw new Error("definition 缺失");
  }
  return definition as Record<string, unknown>;
}

describe("rule.credit.createDraft", () => {
  it("正常路径: 创建草稿返回 completed 回执与两个受影响对象", async () => {
    const handler = newHandler();
    const response = await handler(baseRequest());

    expect(response.status).toBe("completed");
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe("native_rule_authored");
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe("idem-credit-draft-0001");
    expect(response.receipt.completedAt).toBe("2025-01-15T08:30:00.123000Z");
    expect(response.receipt.affectedObjects).toHaveLength(2);
    expect(response.receipt.affectedObjects.map((object) => object.objectType)).toEqual([
      "business_rule_revision",
      "rule_revision_control",
    ]);
    for (const object of response.receipt.affectedObjects) {
      expect(object.revisionRef.kind).toBe("cas");
      expect(object.revisionRef.committedVersion).toBe("2");
    }
    expect(response.result.ruleVersion).toBe("2");
    expect(response.result.ruleRevisionId).toBe(response.receipt.affectedObjects[0]?.objectId);
  });

  it("参数非法: 空 reason / 小写币种 / definition 多余字段都抛 INVALID_ARGUMENT", async () => {
    const handler = newHandler();

    const emptyReason = baseRequest();
    emptyReason["reason"] = "";
    await expect(handler(emptyReason)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    const lowerCurrency = baseRequest();
    parametersOf(lowerCurrency)["currencyCode"] = "cny";
    await expect(handler(lowerCurrency)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    const extraDefinitionField = baseRequest();
    definitionOf(extraDefinitionField)["unknownField"] = "x";
    await expect(handler(extraDefinitionField)).rejects.toBeInstanceOf(RuleCreditCreateDraftError);

    const notObject: unknown = [baseRequest()];
    await expect(handler(notObject)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("重复提交: 相同幂等键与相同负载只落一次，重放标记 replayed=true", async () => {
    const handler = newHandler();
    const first = await handler(baseRequest());
    const second = await handler(baseRequest());

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result.ruleRevisionId).toBe(first.result.ruleRevisionId);
    expect(second.result.ruleVersion).toBe("2");
    expect(second.receipt.affectedObjects).toHaveLength(2);
  });

  it("重复提交: 相同幂等键但负载不同抛 IDEMPOTENCY_CONFLICT", async () => {
    const handler = newHandler();
    await handler(baseRequest());

    const conflicting = baseRequest();
    conflicting["reason"] = "另一个完全不同的原因";
    await expect(handler(conflicting)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("版本 CAS: expectedVersion 过期抛 VERSION_CONFLICT，正确递进则成功", async () => {
    const handler = newHandler();

    const stale = baseRequest();
    definitionOf(stale)["expectedVersion"] = "7";
    await expect(handler(stale)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

    const first = await handler(baseRequest());
    expect(first.result.ruleVersion).toBe("2");

    const next = baseRequest();
    next["idempotencyKey"] = "idem-credit-draft-0002";
    definitionOf(next)["expectedVersion"] = "2";
    const second = await handler(next);
    expect(second.receipt.replayed).toBe(false);
    expect(second.result.ruleVersion).toBe("3");
  });
});
