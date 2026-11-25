/**
 * rule.approveDraft (module M-rule, domain rule).
 *
 * handler (input validation + orchestration) / service (business rules) / repo
 * (in-memory CAS + idempotency store) for the frozen contract
 * `u21-native-rule-lifecycle.2`.
 *
 * Layering:
 *   parseRuleApproveDraftRequest  -> handler level, throws INVALID_REQUEST /
 *                                    UNSUPPORTED_SCHEMA_VERSION
 *   runApproveDraft               -> service level, throws VERSION_CONFLICT /
 *                                    IDEMPOTENCY_CONFLICT
 *   ApproveDraftRepo              -> repo level (CAS versions + idempotency)
 */

import { randomUUID } from "node:crypto";

export const RULE_APPROVE_DRAFT_COMMAND_CODE = "rule.approveDraft" as const;
export const RULE_APPROVE_DRAFT_RESULT_KIND = "native_approveDraft_completed" as const;
export const RULE_LIFECYCLE_SCHEMA_VERSION = "u21-native-rule-lifecycle.2" as const;

const INT64_MAX = 9223372036854775807n;
const BIGINT_DECIMAL_PATTERN = /^[1-9][0-9]{0,18}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const BUSINESS_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const COMPLETED_AT_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{3})Z$/;
const UUID_MAX_LENGTH = 64;

/* -------------------------------------------------------------------------- */
/* contract types                                                             */
/* -------------------------------------------------------------------------- */

export type ApproveDraftObjectType =
  | "business_rule_revision"
  | "rule_revision_control"
  | "approval_instance"
  | "approval_step"
  | "rule_approval_binding"
  | "business_rule_binding";

/** `{ id, expectedVersion }` CAS reference, version is a decimal BIGINT string. */
export interface CasReference {
  id: string;
  expectedVersion: string;
}

export interface RuleApproveDraftPayload {
  ruleRevision: CasReference;
  ruleControl: CasReference;
  contentDigest: string;
  scopeDigest: string;
  submissionId: string;
  approvalInstance: CasReference;
}

export interface RuleApproveDraftRequest {
  schemaVersion: typeof RULE_LIFECYCLE_SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: RuleApproveDraftPayload;
}

export interface RevisionReference {
  kind: "cas";
  committedVersion: string;
}

export interface AffectedObject {
  objectType: ApproveDraftObjectType;
  objectId: string;
  revisionRef: RevisionReference;
}

export interface ApproveDraftReceipt {
  receiptId: string;
  commandCode: typeof RULE_APPROVE_DRAFT_COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: typeof RULE_APPROVE_DRAFT_RESULT_KIND;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface RuleApproveDraftResult {
  ruleRevision: {
    id: string;
    rowVersion: string;
    status: string;
  };
}

export interface RuleApproveDraftResponse {
  status: "completed";
  receipt: ApproveDraftReceipt;
  result: RuleApproveDraftResult;
}

/* -------------------------------------------------------------------------- */
/* domain errors                                                              */
/* -------------------------------------------------------------------------- */

export type RuleApproveDraftErrorCode =
  | "INVALID_REQUEST"
  | "UNSUPPORTED_SCHEMA_VERSION"
  | "VERSION_CONFLICT"
  | "IDEMPOTENCY_CONFLICT";

export interface RuleApproveDraftErrorDetails {
  readonly field?: string;
  readonly [key: string]: unknown;
}

export class RuleApproveDraftError extends Error {
  public readonly code: RuleApproveDraftErrorCode;
  public readonly details: RuleApproveDraftErrorDetails;

  public constructor(
    code: RuleApproveDraftErrorCode,
    message: string,
    details: RuleApproveDraftErrorDetails = {},
  ) {
    super(message);
    this.name = "RuleApproveDraftError";
    this.code = code;
    this.details = details;
  }
}

export function isRuleApproveDraftError(error: unknown): error is RuleApproveDraftError {
  return error instanceof RuleApproveDraftError;
}

function invalid(field: string, message: string): RuleApproveDraftError {
  return new RuleApproveDraftError("INVALID_REQUEST", `${field} ${message}`, { field });
}

/* -------------------------------------------------------------------------- */
/* handler level: input validation                                            */
/* -------------------------------------------------------------------------- */

function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid(field, "must be an object");
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== "string") {
    throw invalid(field, "must be a string");
  }
  if (value.length < min || value.length > max) {
    throw invalid(field, `length must be between ${min} and ${max}`);
  }
  return value;
}

function requireUuid(value: unknown, field: string): string {
  const raw = requireString(value, field, 1, UUID_MAX_LENGTH);
  if (!UUID_PATTERN.test(raw)) {
    throw invalid(field, "must be a uuid");
  }
  return raw;
}

function requireBigintDecimal(value: unknown, field: string): string {
  const raw = requireString(value, field, 1, 19);
  if (!BIGINT_DECIMAL_PATTERN.test(raw)) {
    throw invalid(field, "must be a positive BIGINT decimal string without leading zeros");
  }
  if (BigInt(raw) > INT64_MAX) {
    throw invalid(field, "must fit into the signed 64-bit range");
  }
  return raw;
}

function requireDigest(value: unknown, field: string): string {
  const raw = requireString(value, field, 64, 64);
  if (!DIGEST_PATTERN.test(raw)) {
    throw invalid(field, "must be 64 lowercase hex characters");
  }
  return raw;
}

function requireBusinessDate(value: unknown, field: string): string {
  const raw = requireString(value, field, 10, 10);
  const match = BUSINESS_DATE_PATTERN.exec(raw);
  if (match === null) {
    throw invalid(field, "must use the YYYY-MM-DD date format");
  }
  const [, yearText = "", monthText = "", dayText = ""] = match;
  const year = Number.parseInt(yearText, 10);
  const month = Number.parseInt(monthText, 10);
  const day = Number.parseInt(dayText, 10);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    throw invalid(field, "must be a valid calendar date");
  }
  if (month < 1 || month > 12) {
    throw invalid(field, "must be a valid calendar date");
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) {
    throw invalid(field, "must be a valid calendar date");
  }
  return raw;
}

function requireCasReference(value: unknown, field: string): CasReference {
  const raw = requireObject(value, field);
  return {
    id: requireUuid(raw["id"], `${field}.id`),
    expectedVersion: requireBigintDecimal(raw["expectedVersion"], `${field}.expectedVersion`),
  };
}

export function parseRuleApproveDraftRequest(raw: unknown): RuleApproveDraftRequest {
  const body = requireObject(raw, "request");
  const schemaVersion = requireString(body["schemaVersion"], "schemaVersion", 1, 64);
  if (schemaVersion !== RULE_LIFECYCLE_SCHEMA_VERSION) {
    throw new RuleApproveDraftError(
      "UNSUPPORTED_SCHEMA_VERSION",
      `schemaVersion ${schemaVersion} is not supported by rule.approveDraft`,
      { field: "schemaVersion", expected: RULE_LIFECYCLE_SCHEMA_VERSION, actual: schemaVersion },
    );
  }

  const idempotencyKey = requireString(body["idempotencyKey"], "idempotencyKey", 1, 128);
  const businessDate = requireBusinessDate(body["businessDate"], "businessDate");
  const reason = requireString(body["reason"], "reason", 1, 2000);

  const payload = requireObject(body["payload"], "payload");
  const ruleRevision = requireCasReference(payload["ruleRevision"], "payload.ruleRevision");
  const ruleControl = requireCasReference(payload["ruleControl"], "payload.ruleControl");
  const contentDigest = requireDigest(payload["contentDigest"], "payload.contentDigest");
  const scopeDigest = requireDigest(payload["scopeDigest"], "payload.scopeDigest");
  const submissionId = requireUuid(payload["submissionId"], "payload.submissionId");
  const approvalInstance = requireCasReference(payload["approvalInstance"], "payload.approvalInstance");

  return {
    schemaVersion: RULE_LIFECYCLE_SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: {
      ruleRevision,
      ruleControl,
      contentDigest,
      scopeDigest,
      submissionId,
      approvalInstance,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* repo level: in-memory CAS + idempotency store                              */
/* -------------------------------------------------------------------------- */

export interface IdempotencyRecord {
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly response: RuleApproveDraftResponse;
}

export interface ApproveDraftRepo {
  findIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
  readVersion(objectType: ApproveDraftObjectType, objectId: string): Promise<bigint | undefined>;
  writeVersion(objectType: ApproveDraftObjectType, objectId: string, version: bigint): Promise<void>;
}

export interface ApproveDraftRepoSeed {
  readonly versions?: ReadonlyArray<{
    readonly objectType: ApproveDraftObjectType;
    readonly objectId: string;
    readonly version: string | bigint;
  }>;
}

function versionKey(objectType: ApproveDraftObjectType, objectId: string): string {
  return `${objectType}:${objectId.toLowerCase()}`;
}

export function createInMemoryApproveDraftRepo(seed: ApproveDraftRepoSeed = {}): ApproveDraftRepo {
  const idempotency = new Map<string, IdempotencyRecord>();
  const versions = new Map<string, bigint>();

  for (const entry of seed.versions ?? []) {
    versions.set(versionKey(entry.objectType, entry.objectId), BigInt(entry.version));
  }

  return {
    async findIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
      return idempotency.get(idempotencyKey);
    },
    async saveIdempotency(record: IdempotencyRecord): Promise<void> {
      idempotency.set(record.idempotencyKey, record);
    },
    async readVersion(objectType: ApproveDraftObjectType, objectId: string): Promise<bigint | undefined> {
      return versions.get(versionKey(objectType, objectId));
    },
    async writeVersion(objectType: ApproveDraftObjectType, objectId: string, version: bigint): Promise<void> {
      versions.set(versionKey(objectType, objectId), version);
    },
  };
}

const defaultApproveDraftRepo: ApproveDraftRepo = createInMemoryApproveDraftRepo();

/* -------------------------------------------------------------------------- */
/* helpers                                                                    */
/* -------------------------------------------------------------------------- */

function stableStringify(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const kind = typeof value;
  if (kind === "string" || kind === "number" || kind === "boolean") {
    return JSON.stringify(value);
  }
  if (kind === "object") {
    const record = value as Record<string, unknown>;
    const parts = Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
    return `{${parts.join(",")}}`;
  }
  return "null";
}

function formatCompletedAt(date: Date): string {
  const iso = date.toISOString();
  const match = COMPLETED_AT_PATTERN.exec(iso);
  if (match === null) {
    throw new Error(`unexpected timestamp produced by now(): ${iso}`);
  }
  const [, seconds = "", millis = "000"] = match;
  return `${seconds}.${millis}000Z`;
}

function cloneResponse(response: RuleApproveDraftResponse, replayed: boolean): RuleApproveDraftResponse {
  return {
    status: response.status,
    receipt: {
      receiptId: response.receipt.receiptId,
      commandCode: response.receipt.commandCode,
      idempotencyKey: response.receipt.idempotencyKey,
      completedAt: response.receipt.completedAt,
      resultKind: response.receipt.resultKind,
      replayed,
      affectedObjects: response.receipt.affectedObjects.map((object) => ({
        objectType: object.objectType,
        objectId: object.objectId,
        revisionRef: {
          kind: object.revisionRef.kind,
          committedVersion: object.revisionRef.committedVersion,
        },
      })),
    },
    result: {
      ruleRevision: {
        id: response.result.ruleRevision.id,
        rowVersion: response.result.ruleRevision.rowVersion,
        status: response.result.ruleRevision.status,
      },
    },
  };
}

/* -------------------------------------------------------------------------- */
/* service level                                                              */
/* -------------------------------------------------------------------------- */

interface CommitTarget {
  readonly objectType: ApproveDraftObjectType;
  readonly reference: CasReference;
}

async function runApproveDraft(
  request: RuleApproveDraftRequest,
  repo: ApproveDraftRepo,
  now: () => Date,
  newId: () => string,
): Promise<RuleApproveDraftResponse> {
  const fingerprint = stableStringify(request);

  const existing = await repo.findIdempotency(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new RuleApproveDraftError(
        "IDEMPOTENCY_CONFLICT",
        "idempotencyKey was already used with a different request payload",
        { field: "idempotencyKey", idempotencyKey: request.idempotencyKey },
      );
    }
    return cloneResponse(existing.response, true);
  }

  const targets: ReadonlyArray<CommitTarget> = [
    { objectType: "business_rule_revision", reference: request.payload.ruleRevision },
    { objectType: "rule_revision_control", reference: request.payload.ruleControl },
    { objectType: "approval_instance", reference: request.payload.approvalInstance },
  ];

  const committed: Array<{ objectType: ApproveDraftObjectType; objectId: string; committedVersion: string }> = [];
  for (const target of targets) {
    const expectedVersion = BigInt(target.reference.expectedVersion);
    const currentVersion = await repo.readVersion(target.objectType, target.reference.id);
    if (currentVersion !== undefined && currentVersion !== expectedVersion) {
      throw new RuleApproveDraftError(
        "VERSION_CONFLICT",
        `stale expectedVersion for ${target.objectType}`,
        {
          field: `${target.objectType}.expectedVersion`,
          objectType: target.objectType,
          objectId: target.reference.id,
          expectedVersion: target.reference.expectedVersion,
          actualVersion: currentVersion.toString(),
        },
      );
    }
    committed.push({
      objectType: target.objectType,
      objectId: target.reference.id,
      committedVersion: (expectedVersion + 1n).toString(),
    });
  }

  for (const commit of committed) {
    await repo.writeVersion(commit.objectType, commit.objectId, BigInt(commit.committedVersion));
  }

  const ruleRevisionRowVersion = (BigInt(request.payload.ruleRevision.expectedVersion) + 1n).toString();

  const response: RuleApproveDraftResponse = {
    status: "completed",
    receipt: {
      receiptId: newId(),
      commandCode: RULE_APPROVE_DRAFT_COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      completedAt: formatCompletedAt(now()),
      resultKind: RULE_APPROVE_DRAFT_RESULT_KIND,
      replayed: false,
      affectedObjects: committed.map((commit) => ({
        objectType: commit.objectType,
        objectId: commit.objectId,
        revisionRef: { kind: "cas" as const, committedVersion: commit.committedVersion },
      })),
    },
    result: {
      ruleRevision: {
        id: request.payload.ruleRevision.id,
        rowVersion: ruleRevisionRowVersion,
        status: "approved",
      },
    },
  };

  await repo.saveIdempotency({
    idempotencyKey: request.idempotencyKey,
    fingerprint,
    response: cloneResponse(response, false),
  });

  return response;
}

/* -------------------------------------------------------------------------- */
/* public handler                                                             */
/* -------------------------------------------------------------------------- */

export interface ApproveDraftHandlerDeps {
  readonly repo?: ApproveDraftRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

/**
 * Entry point of `rule.approveDraft`.
 *
 * @throws RuleApproveDraftError with code INVALID_REQUEST | UNSUPPORTED_SCHEMA_VERSION |
 *         VERSION_CONFLICT | IDEMPOTENCY_CONFLICT
 */
export async function handleRuleApproveDraft(
  raw: unknown,
  deps: ApproveDraftHandlerDeps = {},
): Promise<RuleApproveDraftResponse> {
  const request = parseRuleApproveDraftRequest(raw);
  const repo = deps.repo ?? defaultApproveDraftRepo;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());
  return runApproveDraft(request, repo, now, newId);
}

export type ApproveDraftOutcome =
  | { readonly ok: true; readonly body: RuleApproveDraftResponse }
  | {
      readonly ok: false;
      readonly code: RuleApproveDraftErrorCode;
      readonly message: string;
      readonly details: RuleApproveDraftErrorDetails;
    };

/** Transport friendly wrapper: never throws for domain failures. */
export async function executeRuleApproveDraft(
  raw: unknown,
  deps: ApproveDraftHandlerDeps = {},
): Promise<ApproveDraftOutcome> {
  try {
    const body = await handleRuleApproveDraft(raw, deps);
    return { ok: true, body };
  } catch (error) {
    if (isRuleApproveDraftError(error)) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        details: { ...error.details },
      };
    }
    throw error;
  }
}

export default handleRuleApproveDraft;
