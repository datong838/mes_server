import { createHash, randomUUID } from "node:crypto";

export const SUBMIT_DRAFT_SCHEMA_VERSION = "u21-native-rule-lifecycle.2" as const;
export const SUBMIT_DRAFT_COMMAND_CODE = "rule.submitDraft" as const;
export const SUBMIT_DRAFT_RESULT_KIND = "native_submitDraft_completed" as const;

export type SubmitDraftObjectType =
  | "business_rule_revision"
  | "rule_revision_control"
  | "approval_instance"
  | "approval_step"
  | "rule_approval_binding"
  | "business_rule_binding";

export interface CasRef {
  kind: "cas";
  committedVersion: string;
}

export interface AffectedObject {
  objectType: SubmitDraftObjectType;
  objectId: string;
  revisionRef: CasRef;
}

export interface RevisionRefInput {
  id: string;
  expectedVersion: string;
}

export interface SubmitDraftPayload {
  ruleRevision: RevisionRefInput;
  ruleControl: RevisionRefInput;
  contentDigest: string;
  scopeDigest: string;
  validationRunId: string;
  simulationRunId: string;
  scopeConflictRunId: string;
  workflowPolicyRevision: RevisionRefInput;
}

export interface SubmitDraftRequest {
  schemaVersion: typeof SUBMIT_DRAFT_SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: SubmitDraftPayload;
}

export interface SubmitDraftResultRevision {
  id: string;
  rowVersion: string;
  status: string;
}

export interface SubmitDraftResponse {
  status: "completed";
  receipt: {
    receiptId: string;
    commandCode: typeof SUBMIT_DRAFT_COMMAND_CODE;
    idempotencyKey: string;
    completedAt: string;
    resultKind: typeof SUBMIT_DRAFT_RESULT_KIND;
    replayed: boolean;
    affectedObjects: AffectedObject[];
  };
  result: {
    ruleRevision: SubmitDraftResultRevision;
    ruleControl: SubmitDraftResultRevision;
  };
}

export type SubmitDraftErrorCode =
  | "INVALID_ARGUMENT"
  | "VERSION_CONFLICT"
  | "IDEMPOTENCY_KEY_REUSED"
  | "NOT_FOUND"
  | "INTERNAL";

export interface SubmitDraftError {
  code: SubmitDraftErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> = { ok: true; value: T } | { ok: false; error: SubmitDraftError };

export interface StoredIdempotencyRecord {
  idempotencyKey: string;
  requestHash: string;
  response: SubmitDraftResponse;
}

export interface ApplySubmitDraftCommand {
  request: SubmitDraftRequest;
  requestHash: string;
  receivedAt: string;
}

export interface ApplySubmitDraftOutcome {
  affectedObjects: AffectedObject[];
  ruleRevision: SubmitDraftResultRevision;
  ruleControl: SubmitDraftResultRevision;
}

export type ApplySubmitDraftResult =
  | { kind: "applied"; outcome: ApplySubmitDraftOutcome }
  | {
      kind: "version_conflict";
      objectType: SubmitDraftObjectType;
      objectId: string;
      expectedVersion: string;
      actualVersion: string;
    };

export interface SubmitDraftRepo {
  getIdempotencyRecord(idempotencyKey: string): Promise<StoredIdempotencyRecord | null>;
  saveIdempotencyRecord(record: StoredIdempotencyRecord): Promise<void>;
  applySubmitDraft(command: ApplySubmitDraftCommand): Promise<ApplySubmitDraftResult>;
}

export interface SubmitDraftDeps {
  repo: SubmitDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export type SubmitDraftHandler = (rawInput: unknown) => Promise<HandlerResult<SubmitDraftResponse>>;

interface ValidationError {
  path: string;
  message: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;

function fail(
  code: SubmitDraftErrorCode,
  message: string,
  details?: Record<string, unknown>,
): { ok: false; error: SubmitDraftError } {
  if (details === undefined) {
    return { ok: false, error: { code, message } };
  }
  return { ok: false, error: { code, message, details } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isValidPositiveBigintString(value: string): boolean {
  if (!/^[1-9][0-9]{0,18}$/.test(value)) {
    return false;
  }
  if (value.length < 19) {
    return true;
  }
  return value <= "9223372036854775807";
}

interface ReadStringOptions {
  minLength?: number;
  maxLength?: number;
  format?: "date" | "uuid" | "bigint" | "hex64";
}

function readStringField(
  parent: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
  options: ReadStringOptions = {},
): string | undefined {
  const value = parent[key];
  if (typeof value !== "string") {
    errors.push({ path, message: "must be a string" });
    return undefined;
  }
  if (options.minLength !== undefined && value.length < options.minLength) {
    errors.push({ path, message: `must have length >= ${options.minLength}` });
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    errors.push({ path, message: `must have length <= ${options.maxLength}` });
  }
  if (options.format === "uuid" && !UUID_RE.test(value)) {
    errors.push({ path, message: "must be a UUID" });
  } else if (options.format === "date" && !isValidDateString(value)) {
    errors.push({ path, message: "must be a valid date (YYYY-MM-DD)" });
  } else if (options.format === "bigint" && !isValidPositiveBigintString(value)) {
    errors.push({ path, message: "must be a positive BIGINT decimal string" });
  } else if (options.format === "hex64" && !HEX64_RE.test(value)) {
    errors.push({ path, message: "must be a 64-character lowercase hex string" });
  }
  return value;
}

function readObjectField(
  parent: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
): Record<string, unknown> | undefined {
  const value = parent[key];
  if (!isPlainObject(value)) {
    errors.push({ path, message: "must be an object" });
    return undefined;
  }
  return value;
}

function readRevisionField(
  parent: Record<string, unknown>,
  key: string,
  path: string,
  errors: ValidationError[],
): RevisionRefInput | undefined {
  const revision = readObjectField(parent, key, path, errors);
  if (revision === undefined) {
    return undefined;
  }
  const id = readStringField(revision, "id", `${path}.id`, errors, { format: "uuid" });
  const expectedVersion = readStringField(revision, "expectedVersion", `${path}.expectedVersion`, errors, {
    minLength: 1,
    maxLength: 19,
    format: "bigint",
  });
  if (id !== undefined && expectedVersion !== undefined) {
    return { id, expectedVersion };
  }
  return undefined;
}

export function validateSubmitDraftRequest(rawInput: unknown): HandlerResult<SubmitDraftRequest> {
  if (!isPlainObject(rawInput)) {
    return fail("INVALID_ARGUMENT", "request body must be a JSON object", {
      errors: [{ path: "$", message: "must be an object" }],
    });
  }

  const errors: ValidationError[] = [];
  const allowedTopLevel = new Set(["schemaVersion", "idempotencyKey", "businessDate", "reason", "payload"]);
  for (const key of Object.keys(rawInput)) {
    if (!allowedTopLevel.has(key)) {
      errors.push({ path: key, message: "unknown property" });
    }
  }

  const schemaVersion = readStringField(rawInput, "schemaVersion", "schemaVersion", errors, { minLength: 1 });
  if (schemaVersion !== undefined && schemaVersion !== SUBMIT_DRAFT_SCHEMA_VERSION) {
    errors.push({ path: "schemaVersion", message: `must equal ${SUBMIT_DRAFT_SCHEMA_VERSION}` });
  }
  const idempotencyKey = readStringField(rawInput, "idempotencyKey", "idempotencyKey", errors, {
    minLength: 1,
    maxLength: 128,
  });
  const businessDate = readStringField(rawInput, "businessDate", "businessDate", errors, { format: "date" });
  const reason = readStringField(rawInput, "reason", "reason", errors, { minLength: 1, maxLength: 2000 });

  const payload = readObjectField(rawInput, "payload", "payload", errors);
  let payloadValue: SubmitDraftPayload | undefined;
  if (payload !== undefined) {
    const ruleRevision = readRevisionField(payload, "ruleRevision", "payload.ruleRevision", errors);
    const ruleControl = readRevisionField(payload, "ruleControl", "payload.ruleControl", errors);
    const contentDigest = readStringField(payload, "contentDigest", "payload.contentDigest", errors, {
      format: "hex64",
    });
    const scopeDigest = readStringField(payload, "scopeDigest", "payload.scopeDigest", errors, { format: "hex64" });
    const validationRunId = readStringField(payload, "validationRunId", "payload.validationRunId", errors, {
      format: "uuid",
    });
    const simulationRunId = readStringField(payload, "simulationRunId", "payload.simulationRunId", errors, {
      format: "uuid",
    });
    const scopeConflictRunId = readStringField(payload, "scopeConflictRunId", "payload.scopeConflictRunId", errors, {
      format: "uuid",
    });
    const workflowPolicyRevision = readRevisionField(
      payload,
      "workflowPolicyRevision",
      "payload.workflowPolicyRevision",
      errors,
    );

    if (
      ruleRevision !== undefined &&
      ruleControl !== undefined &&
      contentDigest !== undefined &&
      scopeDigest !== undefined &&
      validationRunId !== undefined &&
      simulationRunId !== undefined &&
      scopeConflictRunId !== undefined &&
      workflowPolicyRevision !== undefined
    ) {
      payloadValue = {
        ruleRevision,
        ruleControl,
        contentDigest,
        scopeDigest,
        validationRunId,
        simulationRunId,
        scopeConflictRunId,
        workflowPolicyRevision,
      };
    }
  }

  if (errors.length > 0) {
    return fail("INVALID_ARGUMENT", "request validation failed", { errors });
  }
  if (
    schemaVersion === undefined ||
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    payloadValue === undefined
  ) {
    return fail("INVALID_ARGUMENT", "request validation failed", {
      errors: [{ path: "$", message: "missing required value" }],
    });
  }

  return {
    ok: true,
    value: {
      schemaVersion: SUBMIT_DRAFT_SCHEMA_VERSION,
      idempotencyKey,
      businessDate,
      reason,
      payload: payloadValue,
    },
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? "null" : serialized;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

function hashRequest(request: SubmitDraftRequest): string {
  return createHash("sha256").update(stableStringify(request)).digest("hex");
}

function formatDateTime6(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, -1)}000Z`;
}

function uniqueAffectedObjects(objects: AffectedObject[]): AffectedObject[] {
  const seen = new Set<string>();
  const unique: AffectedObject[] = [];
  for (const object of objects) {
    const key = `${object.objectType}:${object.objectId}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(object);
    }
  }
  return unique;
}

export function createSubmitDraftHandler(deps: SubmitDraftDeps): SubmitDraftHandler {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  return async (rawInput: unknown): Promise<HandlerResult<SubmitDraftResponse>> => {
    try {
      const validation = validateSubmitDraftRequest(rawInput);
      if (!validation.ok) {
        return validation;
      }
      const request = validation.value;
      const requestHash = hashRequest(request);

      const existing = await deps.repo.getIdempotencyRecord(request.idempotencyKey);
      if (existing !== null) {
        if (existing.requestHash !== requestHash) {
          return fail("IDEMPOTENCY_KEY_REUSED", "idempotency key was reused with a different request payload", {
            idempotencyKey: request.idempotencyKey,
          });
        }
        return {
          ok: true,
          value: {
            ...existing.response,
            receipt: {
              ...existing.response.receipt,
              replayed: true,
            },
          },
        };
      }

      const completedAt = formatDateTime6(now());
      const applied = await deps.repo.applySubmitDraft({ request, requestHash, receivedAt: completedAt });
      if (applied.kind === "version_conflict") {
        return fail("VERSION_CONFLICT", "expected version does not match the persisted object version", {
          objectType: applied.objectType,
          objectId: applied.objectId,
          expectedVersion: applied.expectedVersion,
          actualVersion: applied.actualVersion,
        });
      }

      const affectedObjects = uniqueAffectedObjects(applied.outcome.affectedObjects);
      if (affectedObjects.length < 2) {
        return fail("INTERNAL", "apply result produced fewer than 2 affected objects");
      }

      const response: SubmitDraftResponse = {
        status: "completed",
        receipt: {
          receiptId: newId(),
          commandCode: SUBMIT_DRAFT_COMMAND_CODE,
          idempotencyKey: request.idempotencyKey,
          completedAt,
          resultKind: SUBMIT_DRAFT_RESULT_KIND,
          replayed: false,
          affectedObjects,
        },
        result: {
          ruleRevision: applied.outcome.ruleRevision,
          ruleControl: applied.outcome.ruleControl,
        },
      };

      await deps.repo.saveIdempotencyRecord({
        idempotencyKey: request.idempotencyKey,
        requestHash,
        response,
      });

      return { ok: true, value: response };
    } catch (error) {
      return fail("INTERNAL", error instanceof Error ? error.message : "unexpected error");
    }
  };
}

export async function submitDraft(
  rawInput: unknown,
  deps: SubmitDraftDeps,
): Promise<HandlerResult<SubmitDraftResponse>> {
  return createSubmitDraftHandler(deps)(rawInput);
}
