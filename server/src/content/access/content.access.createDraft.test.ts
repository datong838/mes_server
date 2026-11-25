import { describe, expect, it } from "vitest";

import {
  ACCESS_LEVELS,
  InMemoryDraftReceiptRepo,
  SCHEMA_VERSION,
  STAGE,
  createDraftHandler,
  validateCreateDraftRequest,
} from "./content.access.createDraft.handler.js";
import type {
  CreateDraftRequest,
  CreateDraftResponse,
  DocumentRef,
  ErrorBody,
  HandlerResult,
} from "./content.access.createDraft.handler.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SOURCE_ID = "0f1c9a3e-1b2c-4d5e-8f90-1a2b3c4d5e6f";
const VECTOR_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const BODY_ID = "9f8e7d6c-5b4a-4392-8170-605142332415";
const SUBJECT_ID = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const RESOURCE_ID = "3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f";

const FIXED_NOW = "2024-05-01T12:00:00.000Z";
const fixedClock = (): Date => new Date(FIXED_NOW);

function documentRef(documentId: string, version = "1"): DocumentRef {
  return { documentId, revisionId: null, version };
}

function validRequest(overrides: Partial<CreateDraftRequest> = {}): CreateDraftRequest {
  const base: CreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    currentSource: documentRef(SOURCE_ID, "3"),
    iamVector: documentRef(VECTOR_ID, "1"),
    target: { subjectId: SUBJECT_ID, resourceId: RESOURCE_ID, accessLevel: "write" },
    fullBody: documentRef(BODY_ID, "7"),
  };
  return { ...base, ...overrides };
}

function asSuccess(result: HandlerResult): CreateDraftResponse {
  const body = result.body;
  if (!("receiptId" in body)) {
    throw new Error(`expected success body, got ${JSON.stringify(body)}`);
  }
  return body;
}

function asError(result: HandlerResult): ErrorBody {
  const body = result.body;
  if (!("error" in body)) {
    throw new Error(`expected error body, got ${JSON.stringify(body)}`);
  }
  return body;
}

describe("content.access.createDraft", () => {
  it("creates an ACL draft receipt with draft, revision and access-control records", () => {
    const repo = new InMemoryDraftReceiptRepo();
    const result = createDraftHandler(validRequest(), { repo, now: fixedClock });

    expect(result.status).toBe(200);
    expect(result.replayed).toBe(false);

    const body = asSuccess(result);
    expect(body.schemaVersion).toBe(SCHEMA_VERSION);
    expect(body.receiptId).toMatch(UUID_RE);
    expect(body.completedAt).toBe(FIXED_NOW);

    expect(body.result.stage).toBe(STAGE);
    expect(body.result.created.map((entry) => entry.kind)).toEqual([
      "draft",
      "draft_revision",
      "access_control",
    ]);
    for (const entry of body.result.created) {
      expect(entry.id).toMatch(UUID_RE);
      expect(entry.auditCreatedAt).toBe(body.completedAt);
    }
    expect(new Set(body.result.created.map((entry) => entry.id)).size).toBe(3);

    expect(body.result.changed.map((entry) => entry.kind)).toEqual(["draft", "access_control"]);
    for (const entry of body.result.changed) {
      expect(entry.id).toMatch(UUID_RE);
      expect(entry.committedVersion).toBe("1");
    }

    expect(body.result.permittedExplanation.length).toBeGreaterThan(0);
    expect(body.result.permittedExplanation.length).toBeLessThanOrEqual(4000);
    expect(body.result.businessDomainCommandsExecuted).toBe(false);
    expect(body.result.networkDeliveryClaimed).toBe(false);
    expect(body.result.executionAuthorizationGranted).toBe(false);

    // response only carries contract-declared keys (additionalProperties: false)
    expect(Object.keys(body).sort()).toEqual(["completedAt", "receiptId", "result", "schemaVersion"]);
    expect(Object.keys(body.result).sort()).toEqual([
      "businessDomainCommandsExecuted",
      "changed",
      "created",
      "executionAuthorizationGranted",
      "networkDeliveryClaimed",
      "permittedExplanation",
      "stage",
    ]);

    expect(repo.size).toBe(1);
  });

  it("rejects a body that misses the required fullBody document reference", () => {
    const repo = new InMemoryDraftReceiptRepo();
    const invalid = validRequest() as unknown as Record<string, unknown>;
    delete invalid["fullBody"];

    const result = createDraftHandler(invalid, { repo, now: fixedClock });

    expect(result.status).toBe(400);
    const error = asError(result);
    expect(error.error.code).toBe("E_INVALID_INPUT");
    expect(error.error.issues.some((issue) => issue.path === "/fullBody")).toBe(true);
    expect(repo.size).toBe(0);
  });

  it("rejects a target with a malformed subject id and an unknown access level", () => {
    const repo = new InMemoryDraftReceiptRepo();
    const invalid = {
      ...validRequest(),
      target: { subjectId: "not-a-uuid", resourceId: RESOURCE_ID, accessLevel: "superuser" },
    };

    const result = createDraftHandler(invalid, { repo, now: fixedClock });

    expect(result.status).toBe(400);
    const error = asError(result);
    expect(error.error.code).toBe("E_INVALID_INPUT");
    expect(error.error.issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining(["/target/subjectId", "/target/accessLevel"]),
    );
    const levelIssue = error.error.issues.find((issue) => issue.path === "/target/accessLevel");
    expect(levelIssue?.message).toContain(ACCESS_LEVELS.join("|"));
    expect(repo.size).toBe(0);
  });

  it("rejects unknown top-level properties", () => {
    const repo = new InMemoryDraftReceiptRepo();
    const invalid = { ...validRequest(), unexpectedProperty: true };

    const result = createDraftHandler(invalid, { repo, now: fixedClock });

    expect(result.status).toBe(400);
    const error = asError(result);
    expect(error.error.code).toBe("E_INVALID_INPUT");
    expect(error.error.issues.some((issue) => issue.path === "/unexpectedProperty")).toBe(true);
    expect(repo.size).toBe(0);
  });

  it("reports E_SCHEMA_VERSION_UNSUPPORTED for a non-matching schemaVersion const", () => {
    const repo = new InMemoryDraftReceiptRepo();
    const invalid = { ...validRequest(), schemaVersion: "u20-content-lifecycle.design.0" };

    const result = createDraftHandler(invalid, { repo, now: fixedClock });

    expect(result.status).toBe(400);
    const error = asError(result);
    expect(error.error.code).toBe("E_SCHEMA_VERSION_UNSUPPORTED");
    expect(error.error.issues.some((issue) => issue.path === "/schemaVersion")).toBe(true);
    expect(repo.size).toBe(0);
  });

  it("rejects a non-object body", () => {
    const repo = new InMemoryDraftReceiptRepo();
    const result = createDraftHandler("not-an-object", { repo, now: fixedClock });

    expect(result.status).toBe(400);
    const error = asError(result);
    expect(error.error.code).toBe("E_INVALID_INPUT");
    expect(error.error.issues[0]?.path).toBe("/");
  });

  it("is idempotent: replaying the same request returns the identical receipt and does not re-read the clock", () => {
    const repo = new InMemoryDraftReceiptRepo();
    let clockCalls = 0;
    const clock = (): Date => {
      clockCalls += 1;
      return new Date(FIXED_NOW);
    };
    const request = validRequest();

    const first = createDraftHandler(request, { repo, now: clock });
    const second = createDraftHandler(request, { repo, now: clock });

    expect(first.status).toBe(200);
    expect(first.replayed).toBe(false);
    expect(second.status).toBe(200);
    expect(second.replayed).toBe(true);
    expect(asSuccess(second)).toEqual(asSuccess(first));
    expect(repo.size).toBe(1);
    expect(clockCalls).toBe(1);
  });

  it("issues a distinct receipt for a different request payload", () => {
    const repo = new InMemoryDraftReceiptRepo();
    const first = asSuccess(createDraftHandler(validRequest(), { repo, now: fixedClock }));
    const second = asSuccess(
      createDraftHandler(validRequest({ currentSource: documentRef(SOURCE_ID, "4") }), {
        repo,
        now: fixedClock,
      }),
    );

    expect(first.receiptId).not.toBe(second.receiptId);
    expect(first.result.created[0]?.id).not.toBe(second.result.created[0]?.id);
    expect(repo.size).toBe(2);
  });

  it("validateCreateDraftRequest accepts uuid revision ids and flags broken document refs", () => {
    const accepted = validateCreateDraftRequest(
      validRequest({
        fullBody: { documentId: BODY_ID, revisionId: VECTOR_ID, version: "2" },
      }),
    );
    expect(accepted.ok).toBe(true);

    const rejected = validateCreateDraftRequest(
      validRequest({
        currentSource: { documentId: "nope", revisionId: null, version: "0" },
      }),
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.code).toBe("E_INVALID_INPUT");
      expect(rejected.issues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining(["/currentSource/documentId", "/currentSource/version"]),
      );
    }
  });
});
