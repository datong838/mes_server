import { describe, expect, it } from "vitest";
import {
  createSubmitDraftHandler,
  type ApplySubmitDraftResult,
  type StoredIdempotencyRecord,
  type SubmitDraftRepo,
} from "./rule.submitDraft.handler.js";

const RULE_REVISION_ID = "11111111-1111-4111-8111-111111111111";
const RULE_CONTROL_ID = "22222222-2222-4222-8222-222222222222";
const APPROVAL_INSTANCE_ID = "77777777-7777-4777-8777-777777777777";

const baseRequest = {
  schemaVersion: "u21-native-rule-lifecycle.2",
  idempotencyKey: "idem-rule-submit-draft-001",
  businessDate: "2025-01-15",
  reason: "submit draft for approval",
  payload: {
    ruleRevision: { id: RULE_REVISION_ID, expectedVersion: "1" },
    ruleControl: { id: RULE_CONTROL_ID, expectedVersion: "1" },
    contentDigest: "a".repeat(64),
    scopeDigest: "b".repeat(64),
    validationRunId: "33333333-3333-4333-8333-333333333333",
    simulationRunId: "44444444-4444-4444-8444-444444444444",
    scopeConflictRunId: "55555555-5555-4555-8555-555555555555",
    workflowPolicyRevision: {
      id: "66666666-6666-4666-8666-666666666666",
      expectedVersion: "3",
    },
  },
};

class InMemoryRepo implements SubmitDraftRepo {
  private readonly records = new Map<string, StoredIdempotencyRecord>();
  public applyCalls = 0;
  public applyResult: ApplySubmitDraftResult = {
    kind: "applied",
    outcome: {
      affectedObjects: [
        {
          objectType: "business_rule_revision",
          objectId: RULE_REVISION_ID,
          revisionRef: { kind: "cas", committedVersion: "2" },
        },
        {
          objectType: "rule_revision_control",
          objectId: RULE_CONTROL_ID,
          revisionRef: { kind: "cas", committedVersion: "2" },
        },
        {
          objectType: "approval_instance",
          objectId: APPROVAL_INSTANCE_ID,
          revisionRef: { kind: "cas", committedVersion: "1" },
        },
      ],
      ruleRevision: { id: RULE_REVISION_ID, rowVersion: "2", status: "draft" },
      ruleControl: { id: RULE_CONTROL_ID, rowVersion: "2", status: "active" },
    },
  };

  public async getIdempotencyRecord(idempotencyKey: string): Promise<StoredIdempotencyRecord | null> {
    return this.records.get(idempotencyKey) ?? null;
  }

  public async saveIdempotencyRecord(record: StoredIdempotencyRecord): Promise<void> {
    this.records.set(record.idempotencyKey, record);
  }

  public async applySubmitDraft(): Promise<ApplySubmitDraftResult> {
    this.applyCalls += 1;
    return this.applyResult;
  }
}

function makeHandler(repo: InMemoryRepo) {
  return createSubmitDraftHandler({
    repo,
    now: () => new Date("2025-01-15T10:20:30.123Z"),
    newId: () => "99999999-9999-4999-8999-999999999999",
  });
}

describe("rule.submitDraft handler", () => {
  it("completes a valid draft submission and returns a receipt", async () => {
    const repo = new InMemoryRepo();
    const handler = makeHandler(repo);

    const result = await handler(baseRequest);

    if (!result.ok) {
      throw new Error(`unexpected error: ${JSON.stringify(result.error)}`);
    }
    expect(result.value.status).toBe("completed");
    expect(result.value.receipt.commandCode).toBe("rule.submitDraft");
    expect(result.value.receipt.resultKind).toBe("native_submitDraft_completed");
    expect(result.value.receipt.replayed).toBe(false);
    expect(result.value.receipt.completedAt).toBe("2025-01-15T10:20:30.123000Z");
    expect(result.value.receipt.affectedObjects.length).toBeGreaterThanOrEqual(2);
    expect(repo.applyCalls).toBe(1);
  });

  it("rejects invalid request parameters with INVALID_ARGUMENT", async () => {
    const repo = new InMemoryRepo();
    const handler = makeHandler(repo);

    const result = await handler({ ...baseRequest, reason: "" });

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("INVALID_ARGUMENT");
    expect(result.error.details?.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "reason" })]),
    );
    expect(repo.applyCalls).toBe(0);
  });

  it("replays the stored receipt for a duplicate idempotent submission", async () => {
    const repo = new InMemoryRepo();
    const handler = makeHandler(repo);

    const first = await handler(baseRequest);
    const second = await handler(baseRequest);

    if (!first.ok || !second.ok) {
      throw new Error("expected both submissions to succeed");
    }
    expect(second.value.receipt.replayed).toBe(true);
    expect(second.value.receipt.receiptId).toBe(first.value.receipt.receiptId);
    expect(repo.applyCalls).toBe(1);
  });

  it("rejects reuse of an idempotency key with a different payload", async () => {
    const repo = new InMemoryRepo();
    const handler = makeHandler(repo);

    const first = await handler(baseRequest);
    const second = await handler({ ...baseRequest, reason: "a different reason" });

    if (!first.ok) {
      throw new Error("expected first submission to succeed");
    }
    expect(second.ok).toBe(false);
    if (second.ok) {
      return;
    }
    expect(second.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(repo.applyCalls).toBe(1);
  });

  it("maps a CAS version conflict to VERSION_CONFLICT", async () => {
    const repo = new InMemoryRepo();
    repo.applyResult = {
      kind: "version_conflict",
      objectType: "business_rule_revision",
      objectId: RULE_REVISION_ID,
      expectedVersion: "1",
      actualVersion: "2",
    };
    const handler = makeHandler(repo);

    const result = await handler(baseRequest);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("VERSION_CONFLICT");
    expect(result.error.details).toEqual(
      expect.objectContaining({ objectId: RULE_REVISION_ID, expectedVersion: "1", actualVersion: "2" }),
    );
    expect(repo.applyCalls).toBe(1);
  });
});
