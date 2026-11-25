import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  COMMAND_CODE,
  CommandError,
  createInMemoryDraftRepo,
  handleCreateDraft,
} from "./rule.quality_resolver.createDraft.handler.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

interface RequestJson {
  schemaVersion: string;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    parameterFamily: string;
    definition: { id: string; expectedVersion: string };
    profileAdoptionId: string;
    engineManifestRevisionId: string;
    parameters: {
      schemaVersion: string;
      algorithmCode: string;
      applicabilityPolicyRevisionId: string;
      tieHandling: string;
      mandatoryHandling: string;
      optionalWaiver: string;
      noPredicateOutcome: string;
    };
    scope: {
      legalEntityIds: string[];
      siteIds: string[];
      itemIds: string[];
      partnerIds: string[];
    };
  };
}

function validRequest(): RequestJson {
  return {
    schemaVersion: "u21-native-rule-authoring.2",
    idempotencyKey: `idem-${randomUUID()}`,
    businessDate: "2024-05-06",
    reason: "author quality resolver policy draft",
    payload: {
      parameterFamily: "quality_resolver",
      definition: { id: randomUUID(), expectedVersion: "4" },
      profileAdoptionId: randomUUID(),
      engineManifestRevisionId: randomUUID(),
      parameters: {
        schemaVersion: "quality.resolver-policy.1",
        algorithmCode: "all_applicable_v1",
        applicabilityPolicyRevisionId: randomUUID(),
        tieHandling: "conflict",
        mandatoryHandling: "never_exclude_or_waive",
        optionalWaiver: "forbid",
        noPredicateOutcome: "recorded",
      },
      scope: {
        legalEntityIds: [randomUUID()],
        siteIds: [],
        itemIds: [],
        partnerIds: [],
      },
    },
  };
}

async function expectCommandError(work: Promise<unknown>, code: CommandError["code"]): Promise<CommandError> {
  let captured: unknown;
  try {
    await work;
  } catch (error) {
    captured = error;
  }
  expect(captured).toBeInstanceOf(CommandError);
  const commandError = captured as CommandError;
  expect(commandError.code).toBe(code);
  return commandError;
}

describe("rule.quality_resolver.createDraft", () => {
  it("creates a native rule draft and returns a completed receipt with CAS versions", async () => {
    const repo = createInMemoryDraftRepo();
    const request = validRequest();

    const response = await handleCreateDraft(request, { repo });

    expect(response.status).toBe("completed");
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe("native_rule_authored");
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe(request.idempotencyKey);
    expect(response.receipt.receiptId).toMatch(UUID_RE);
    expect(response.receipt.completedAt).toMatch(DATETIME_RE);

    expect(response.result.ruleVersion).toBe("5");
    expect(response.result.ruleRevisionId).toMatch(UUID_RE);

    const [revision, control] = response.receipt.affectedObjects;
    expect(revision.objectType).toBe("business_rule_revision");
    expect(control.objectType).toBe("rule_revision_control");
    expect(revision.objectId).toBe(response.result.ruleRevisionId);
    expect(revision.objectId).toMatch(UUID_RE);
    expect(control.objectId).toMatch(UUID_RE);
    expect(revision.revisionRef).toEqual({ kind: "cas", committedVersion: "5" });
    expect(control.revisionRef).toEqual({ kind: "cas", committedVersion: "5" });
    expect(response.receipt.affectedObjects.map((object) => object.objectType).sort()).toEqual([
      "business_rule_revision",
      "rule_revision_control",
    ]);
  });

  it("rejects invalid parameters with INVALID_ARGUMENT", async () => {
    const repo = createInMemoryDraftRepo();
    const base = validRequest();

    await expectCommandError(handleCreateDraft({ ...base, reason: "" }, { repo }), "INVALID_ARGUMENT");
    await expectCommandError(
      handleCreateDraft({ ...base, schemaVersion: "u21-native-rule-authoring.1" }, { repo }),
      "INVALID_ARGUMENT",
    );
    await expectCommandError(handleCreateDraft({ ...base, businessDate: "2024-02-30" }, { repo }), "INVALID_ARGUMENT");
    await expectCommandError(
      handleCreateDraft({ ...base, unexpectedTopLevelField: true }, { repo }),
      "INVALID_ARGUMENT",
    );

    const badVersion = {
      ...base,
      payload: { ...base.payload, definition: { ...base.payload.definition, expectedVersion: "0" } },
    };
    await expectCommandError(handleCreateDraft(badVersion, { repo }), "INVALID_ARGUMENT");

    const emptyScope = {
      ...base,
      payload: { ...base.payload, scope: { ...base.payload.scope, legalEntityIds: [] } },
    };
    await expectCommandError(handleCreateDraft(emptyScope, { repo }), "INVALID_ARGUMENT");

    const duplicatedEntity = randomUUID();
    const duplicatedScope = {
      ...base,
      payload: { ...base.payload, scope: { ...base.payload.scope, legalEntityIds: [duplicatedEntity, duplicatedEntity] } },
    };
    await expectCommandError(handleCreateDraft(duplicatedScope, { repo }), "INVALID_ARGUMENT");

    const badAlgorithm = {
      ...base,
      payload: { ...base.payload, parameters: { ...base.payload.parameters, algorithmCode: "first_wins_v1" } },
    };
    await expectCommandError(handleCreateDraft(badAlgorithm, { repo }), "INVALID_ARGUMENT");

    await expectCommandError(handleCreateDraft(null, { repo }), "INVALID_ARGUMENT");
  });

  it("replays the stored receipt for a repeated idempotency key", async () => {
    const repo = createInMemoryDraftRepo();
    const request = validRequest();

    const first = await handleCreateDraft(request, { repo });
    const second = await handleCreateDraft(request, { repo });

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);
    expect(second.receipt.idempotencyKey).toBe(request.idempotencyKey);
  });

  it("rejects a reused idempotency key with a different payload", async () => {
    const repo = createInMemoryDraftRepo();
    const base = validRequest();

    await handleCreateDraft(base, { repo });

    const conflicting = { ...base, reason: "a different authoring reason" };
    const error = await expectCommandError(handleCreateDraft(conflicting, { repo }), "IDEMPOTENCY_KEY_CONFLICT");
    expect(error.message).toContain("idempotencyKey");
  });

  it("rejects a stale expectedVersion with VERSION_CONFLICT and accepts the committed version", async () => {
    const repo = createInMemoryDraftRepo();
    const base = validRequest();
    const ruleId = base.payload.definition.id;

    const first = await handleCreateDraft(
      { ...base, payload: { ...base.payload, definition: { id: ruleId, expectedVersion: "7" } } },
      { repo },
    );
    expect(first.result.ruleVersion).toBe("8");

    const stale = {
      ...base,
      idempotencyKey: `${base.idempotencyKey}-stale`,
      payload: { ...base.payload, definition: { id: ruleId, expectedVersion: "7" } },
    };
    await expectCommandError(handleCreateDraft(stale, { repo }), "VERSION_CONFLICT");

    const fresh = {
      ...base,
      idempotencyKey: `${base.idempotencyKey}-fresh`,
      payload: { ...base.payload, definition: { id: ruleId, expectedVersion: "8" } },
    };
    const third = await handleCreateDraft(fresh, { repo });
    expect(third.result.ruleVersion).toBe("9");
    expect(third.receipt.affectedObjects[0].revisionRef.committedVersion).toBe("9");
    expect(third.receipt.replayed).toBe(false);
  });
});
