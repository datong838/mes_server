import { describe, expect, it } from "vitest";

import {
  createInMemoryApproveDraftRepo,
  executeRuleApproveDraft,
  handleRuleApproveDraft,
  isRuleApproveDraftError,
  RuleApproveDraftError,
  type RuleApproveDraftRequest,
} from "./rule.approveDraft.handler.js";

const RULE_REVISION_ID = "11111111-1111-4111-8111-111111111111";
const RULE_CONTROL_ID = "22222222-2222-4222-8222-222222222222";
const APPROVAL_INSTANCE_ID = "33333333-3333-4333-8333-333333333333";
const SUBMISSION_ID = "44444444-4444-4444-8444-444444444444";
const RECEIPT_ID = "55555555-5555-4555-8555-555555555555";
const SECOND_RECEIPT_ID = "66666666-6666-4666-8666-666666666666";
const FALLBACK_RECEIPT_ID = "77777777-7777-4777-8777-777777777777";
const CONTENT_DIGEST = "a".repeat(64);
const SCOPE_DIGEST = "b".repeat(64);

function buildRequest(): RuleApproveDraftRequest {
  return {
    schemaVersion: "u21-native-rule-lifecycle.2",
    idempotencyKey: "idem-rule-approve-draft-0001",
    businessDate: "2024-05-06",
    reason: "approve draft revision 7 for release",
    payload: {
      ruleRevision: { id: RULE_REVISION_ID, expectedVersion: "7" },
      ruleControl: { id: RULE_CONTROL_ID, expectedVersion: "3" },
      contentDigest: CONTENT_DIGEST,
      scopeDigest: SCOPE_DIGEST,
      submissionId: SUBMISSION_ID,
      approvalInstance: { id: APPROVAL_INSTANCE_ID, expectedVersion: "1" },
    },
  };
}

async function captureError(run: () => Promise<unknown>): Promise<RuleApproveDraftError> {
  try {
    await run();
  } catch (error) {
    if (isRuleApproveDraftError(error)) {
      return error;
    }
    throw error;
  }
  throw new Error("expected rule.approveDraft to reject, but it resolved");
}

describe("rule.approveDraft", () => {
  it("commits the CAS chain and returns a completed receipt", async () => {
    const repo = createInMemoryApproveDraftRepo();

    const response = await handleRuleApproveDraft(buildRequest(), {
      repo,
      now: () => new Date("2024-05-06T07:08:09.123Z"),
      newId: () => RECEIPT_ID,
    });

    expect(response.status).toBe("completed");
    expect(response.receipt.receiptId).toBe(RECEIPT_ID);
    expect(response.receipt.commandCode).toBe("rule.approveDraft");
    expect(response.receipt.resultKind).toBe("native_approveDraft_completed");
    expect(response.receipt.idempotencyKey).toBe("idem-rule-approve-draft-0001");
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe("2024-05-06T07:08:09.123000Z");
    expect(response.receipt.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

    expect(response.receipt.affectedObjects).toHaveLength(3);
    expect(response.receipt.affectedObjects.map((object) => object.objectType)).toEqual([
      "business_rule_revision",
      "rule_revision_control",
      "approval_instance",
    ]);
    expect(response.receipt.affectedObjects.map((object) => object.objectId)).toEqual([
      RULE_REVISION_ID,
      RULE_CONTROL_ID,
      APPROVAL_INSTANCE_ID,
    ]);
    expect(new Set(response.receipt.affectedObjects.map((object) => object.objectId)).size).toBe(3);
    for (const object of response.receipt.affectedObjects) {
      expect(object.revisionRef.kind).toBe("cas");
      expect(object.revisionRef.committedVersion).toMatch(/^[1-9][0-9]{0,18}$/);
    }

    expect(response.result.ruleRevision.id).toBe(RULE_REVISION_ID);
    expect(response.result.ruleRevision.rowVersion).toBe("8");
    expect(response.result.ruleRevision.status).toBe("approved");

    expect((await repo.readVersion("business_rule_revision", RULE_REVISION_ID))?.toString()).toBe("8");
    expect((await repo.readVersion("rule_revision_control", RULE_CONTROL_ID))?.toString()).toBe("4");
    expect((await repo.readVersion("approval_instance", APPROVAL_INSTANCE_ID))?.toString()).toBe("2");
  });

  it("rejects an unsupported schemaVersion with UNSUPPORTED_SCHEMA_VERSION", async () => {
    const repo = createInMemoryApproveDraftRepo();
    const request = buildRequest();

    const error = await captureError(() =>
      handleRuleApproveDraft({ ...request, schemaVersion: "u21-native-rule-lifecycle.1" }, { repo }),
    );
    expect(error.code).toBe("UNSUPPORTED_SCHEMA_VERSION");
    expect(error.details["field"]).toBe("schemaVersion");
    expect(error.details["expected"]).toBe("u21-native-rule-lifecycle.2");

    const missing = await captureError(() =>
      handleRuleApproveDraft({ ...request, schemaVersion: undefined }, { repo }),
    );
    expect(missing.code).toBe("INVALID_REQUEST");
    expect(missing.details["field"]).toBe("schemaVersion");
  });

  it("rejects malformed request fields with INVALID_REQUEST", async () => {
    const repo = createInMemoryApproveDraftRepo();

    const badDigest = buildRequest();
    badDigest.payload.contentDigest = "NOT-A-DIGEST";
    const digestError = await captureError(() => handleRuleApproveDraft(badDigest, { repo }));
    expect(digestError.code).toBe("INVALID_REQUEST");
    expect(digestError.details["field"]).toBe("payload.contentDigest");

    const badDate = buildRequest();
    badDate.businessDate = "2024-02-31";
    const dateError = await captureError(() => handleRuleApproveDraft(badDate, { repo }));
    expect(dateError.code).toBe("INVALID_REQUEST");
    expect(dateError.details["field"]).toBe("businessDate");

    const emptyKey = buildRequest();
    emptyKey.idempotencyKey = "";
    const keyError = await captureError(() => handleRuleApproveDraft(emptyKey, { repo }));
    expect(keyError.code).toBe("INVALID_REQUEST");
    expect(keyError.details["field"]).toBe("idempotencyKey");

    const badVersion = buildRequest();
    badVersion.payload.ruleControl.expectedVersion = "0";
    const versionError = await captureError(() => handleRuleApproveDraft(badVersion, { repo }));
    expect(versionError.code).toBe("INVALID_REQUEST");
    expect(versionError.details["field"]).toBe("payload.ruleControl.expectedVersion");

    const badUuid = buildRequest();
    badUuid.payload.submissionId = "not-a-uuid";
    const uuidError = await captureError(() => handleRuleApproveDraft(badUuid, { repo }));
    expect(uuidError.code).toBe("INVALID_REQUEST");
    expect(uuidError.details["field"]).toBe("payload.submissionId");

    const noPayload = await captureError(() =>
      handleRuleApproveDraft({ ...buildRequest(), payload: null }, { repo }),
    );
    expect(noPayload.code).toBe("INVALID_REQUEST");
    expect(noPayload.details["field"]).toBe("payload");
  });

  it("replays the stored receipt for a repeated idempotencyKey", async () => {
    const repo = createInMemoryApproveDraftRepo();
    const receiptIds = [RECEIPT_ID, SECOND_RECEIPT_ID];
    let index = 0;
    const newId = (): string => receiptIds[index++] ?? FALLBACK_RECEIPT_ID;

    const first = await handleRuleApproveDraft(buildRequest(), {
      repo,
      newId,
      now: () => new Date("2024-05-06T07:08:09.123Z"),
    });
    const second = await handleRuleApproveDraft(buildRequest(), {
      repo,
      newId,
      now: () => new Date("2024-05-06T09:30:00.000Z"),
    });

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);

    // the replay must not commit the CAS chain a second time
    const staleRequest = buildRequest();
    staleRequest.idempotencyKey = "idem-rule-approve-draft-0002";
    const staleError = await captureError(() => handleRuleApproveDraft(staleRequest, { repo }));
    expect(staleError.code).toBe("VERSION_CONFLICT");
  });

  it("rejects a reused idempotencyKey with a different payload with IDEMPOTENCY_CONFLICT", async () => {
    const repo = createInMemoryApproveDraftRepo();
    await handleRuleApproveDraft(buildRequest(), { repo, newId: () => RECEIPT_ID });

    const conflicting = buildRequest();
    conflicting.reason = "a completely different reason for the same key";

    const error = await captureError(() => handleRuleApproveDraft(conflicting, { repo }));
    expect(error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(error.details["field"]).toBe("idempotencyKey");
    expect(error.details["idempotencyKey"]).toBe("idem-rule-approve-draft-0001");
  });

  it("rejects a stale expectedVersion with VERSION_CONFLICT", async () => {
    const repo = createInMemoryApproveDraftRepo({
      versions: [{ objectType: "business_rule_revision", objectId: RULE_REVISION_ID, version: "9" }],
    });

    const error = await captureError(() => handleRuleApproveDraft(buildRequest(), { repo }));
    expect(error.code).toBe("VERSION_CONFLICT");
    expect(error.details["objectType"]).toBe("business_rule_revision");
    expect(error.details["objectId"]).toBe(RULE_REVISION_ID);
    expect(error.details["expectedVersion"]).toBe("7");
    expect(error.details["actualVersion"]).toBe("9");

    // nothing was committed and nothing was persisted for replay
    expect((await repo.readVersion("rule_revision_control", RULE_CONTROL_ID))).toBeUndefined();
    expect(await repo.findIdempotency("idem-rule-approve-draft-0001")).toBeUndefined();
  });

  it("maps domain failures to stable codes through executeRuleApproveDraft", async () => {
    const okOutcome = await executeRuleApproveDraft(buildRequest(), {
      repo: createInMemoryApproveDraftRepo(),
      newId: () => RECEIPT_ID,
      now: () => new Date("2024-05-06T07:08:09.123Z"),
    });
    expect(okOutcome.ok).toBe(true);
    if (okOutcome.ok) {
      expect(okOutcome.body.status).toBe("completed");
      expect(okOutcome.body.result.ruleRevision.rowVersion).toBe("8");
    }

    const invalidRequest = buildRequest();
    invalidRequest.payload.scopeDigest = "zz";
    const failure = await executeRuleApproveDraft(invalidRequest, {
      repo: createInMemoryApproveDraftRepo(),
    });
    expect(failure.ok).toBe(false);
    if (!failure.ok) {
      expect(failure.code).toBe("INVALID_REQUEST");
      expect(failure.details["field"]).toBe("payload.scopeDigest");
    }
  });
});
