import { randomUUID } from "node:crypto";

/**
 * M-rule / rule 域 —— rule.quality_resolver.createDraft
 *
 * 冻结契约（只读）：
 * - cloud/contracts/schemas/rule.quality_resolver.createDraft.request.schema.json
 * - cloud/contracts/schemas/rule.quality_resolver.createDraft.response.schema.json
 *
 * 分层：handler（入参校验 + 编排） / service（业务：CAS 版本推演、幂等重放） / repo（内存数据访问）。
 * 错误码：INVALID_ARGUMENT | IDEMPOTENCY_KEY_CONFLICT | VERSION_CONFLICT。
 */

export const COMMAND_CODE = "rule.quality_resolver.createDraft" as const;
export const SCHEMA_VERSION = "u21-native-rule-authoring.2" as const;
export const PARAMETER_FAMILY = "quality_resolver" as const;
export const PARAMETER_SCHEMA_VERSION = "quality.resolver-policy.1" as const;
export const RESULT_KIND = "native_rule_authored" as const;

export const ALGORITHM_CODES = ["all_applicable_v1", "priority_with_mandatory_v1"] as const;
export const OPTIONAL_WAIVERS = ["forbid", "limited_approval"] as const;

export const MAX_LIST_ITEMS = 500;
export const BIGINT_MAX: bigint = BigInt("9223372036854775807");

export type AlgorithmCode = (typeof ALGORITHM_CODES)[number];
export type OptionalWaiver = (typeof OPTIONAL_WAIVERS)[number];
export type CommandErrorCode = "INVALID_ARGUMENT" | "IDEMPOTENCY_KEY_CONFLICT" | "VERSION_CONFLICT";

export class CommandError extends Error {
  readonly code: CommandErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: CommandErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "CommandError";
    this.code = code;
    this.details = details;
  }
}

export interface DefinitionInput {
  id: string;
  expectedVersion: string;
}

export interface ParametersInput {
  schemaVersion: typeof PARAMETER_SCHEMA_VERSION;
  algorithmCode: AlgorithmCode;
  applicabilityPolicyRevisionId: string;
  tieHandling: "conflict";
  mandatoryHandling: "never_exclude_or_waive";
  optionalWaiver: OptionalWaiver;
  noPredicateOutcome: "recorded";
}

export interface ScopeInput {
  legalEntityIds: string[];
  siteIds?: string[];
  itemIds?: string[];
  partnerIds?: string[];
}

export interface PayloadInput {
  parameterFamily: typeof PARAMETER_FAMILY;
  definition: DefinitionInput;
  profileAdoptionId?: string;
  engineManifestRevisionId?: string;
  parameters: ParametersInput;
  scope: ScopeInput;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: PayloadInput;
}

export type AffectedObjectType = "business_rule_revision" | "rule_revision_control";

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: { kind: "cas"; committedVersion: string };
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: typeof RESULT_KIND;
  replayed: boolean;
  affectedObjects: [AffectedObject, AffectedObject];
}

export interface CreateDraftResult {
  ruleRevisionId: string;
  ruleVersion: string;
}

export interface CreateDraftResponse {
  status: "completed";
  receipt: CreateDraftReceipt;
  result: CreateDraftResult;
}

export interface IdempotencyRecord {
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface DraftRepo {
  getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  putIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): Promise<void>;
  getCommittedVersion(ruleId: string): Promise<string | undefined>;
  putCommittedVersion(ruleId: string, committedVersion: string): Promise<void>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BIGINT_RE = /^[1-9][0-9]*$/;

const REQUEST_KEYS = ["schemaVersion", "idempotencyKey", "businessDate", "reason", "payload"] as const;
const PAYLOAD_KEYS = [
  "parameterFamily",
  "definition",
  "profileAdoptionId",
  "engineManifestRevisionId",
  "parameters",
  "scope",
] as const;
const PAYLOAD_REQUIRED_KEYS = ["parameterFamily", "definition", "parameters", "scope"] as const;
const DEFINITION_KEYS = ["id", "expectedVersion"] as const;
const PARAMETERS_KEYS = [
  "schemaVersion",
  "algorithmCode",
  "applicabilityPolicyRevisionId",
  "tieHandling",
  "mandatoryHandling",
  "optionalWaiver",
  "noPredicateOutcome",
] as const;

type Obj = Record<string, unknown>;

function fail(code: CommandErrorCode, message: string, details?: Record<string, unknown>): never {
  throw new CommandError(code, message, details);
}

function asObject(value: unknown, path: string): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail("INVALID_ARGUMENT", `${path} must be a JSON object`, { path });
  }
  return value as Obj;
}

function assertNoUnknownKeys(obj: Obj, allowed: readonly string[], path: string): void {
  const allowedSet = new Set<string>(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      fail("INVALID_ARGUMENT", `${path}.${key} is not allowed`, { path: `${path}.${key}` });
    }
  }
}

function assertPresent(obj: Obj, key: string, path: string): void {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) {
    fail("INVALID_ARGUMENT", `${path}.${key} is required`, { path: `${path}.${key}` });
  }
}

function requireString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== "string") {
    fail("INVALID_ARGUMENT", `${path} must be a string`, { path });
  }
  if (value.length < minLength || value.length > maxLength) {
    fail("INVALID_ARGUMENT", `${path} length must be between ${minLength} and ${maxLength}`, {
      path,
      length: value.length,
    });
  }
  return value;
}

function requireUuid(value: unknown, path: string): string {
  const text = requireString(value, path, 36, 36);
  if (!UUID_RE.test(text)) {
    fail("INVALID_ARGUMENT", `${path} must be a uuid`, { path });
  }
  return text;
}

function requireDate(value: unknown, path: string): string {
  const text = requireString(value, path, 10, 10);
  if (!DATE_RE.test(text)) {
    fail("INVALID_ARGUMENT", `${path} must be an ISO date (YYYY-MM-DD)`, { path });
  }
  const year = Number(text.slice(0, 4));
  const month = Number(text.slice(5, 7));
  const day = Number(text.slice(8, 10));
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    fail("INVALID_ARGUMENT", `${path} is not a real calendar date`, { path });
  }
  return text;
}

function requireBigintString(value: unknown, path: string): string {
  const text = requireString(value, path, 1, 19);
  if (!BIGINT_RE.test(text)) {
    fail("INVALID_ARGUMENT", `${path} must be a positive decimal BIGINT string`, { path });
  }
  if (BigInt(text) > BIGINT_MAX) {
    fail("INVALID_ARGUMENT", `${path} exceeds BIGINT range`, { path });
  }
  return text;
}

function requireEnum<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  if (typeof value !== "string") {
    fail("INVALID_ARGUMENT", `${path} must be a string`, { path });
  }
  const matched = allowed.find((candidate) => candidate === value);
  if (matched === undefined) {
    fail("INVALID_ARGUMENT", `${path} must be one of ${allowed.join(", ")}`, { path });
  }
  return matched;
}

function requireConst<T extends string>(value: unknown, expected: T, path: string): T {
  if (value !== expected) {
    fail("INVALID_ARGUMENT", `${path} must equal "${expected}"`, { path });
  }
  return expected;
}

function parseIdList(value: unknown, path: string, minItems: number): string[] {
  if (!Array.isArray(value)) {
    fail("INVALID_ARGUMENT", `${path} must be an array`, { path });
  }
  const items = value as unknown[];
  if (items.length < minItems) {
    fail("INVALID_ARGUMENT", `${path} must contain at least ${minItems} item(s)`, { path, size: items.length });
  }
  if (items.length > MAX_LIST_ITEMS) {
    fail("INVALID_ARGUMENT", `${path} must contain at most ${MAX_LIST_ITEMS} items`, {
      path,
      size: items.length,
    });
  }
  const parsed: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    const itemPath = `${path}[${index}]`;
    const id = requireUuid(items[index], itemPath);
    if (seen.has(id)) {
      fail("INVALID_ARGUMENT", `${path} must contain unique items`, { path, duplicated: id });
    }
    seen.add(id);
    parsed.push(id);
  }
  return parsed;
}

function parseDefinition(value: unknown): DefinitionInput {
  const path = "request.payload.definition";
  const obj = asObject(value, path);
  assertNoUnknownKeys(obj, DEFINITION_KEYS, path);
  for (const key of DEFINITION_KEYS) {
    assertPresent(obj, key, path);
  }
  return {
    id: requireUuid(obj["id"], `${path}.id`),
    expectedVersion: requireBigintString(obj["expectedVersion"], `${path}.expectedVersion`),
  };
}

function parseParameters(value: unknown): ParametersInput {
  const path = "request.payload.parameters";
  const obj = asObject(value, path);
  assertNoUnknownKeys(obj, PARAMETERS_KEYS, path);
  for (const key of PARAMETERS_KEYS) {
    assertPresent(obj, key, path);
  }
  return {
    schemaVersion: requireConst(obj["schemaVersion"], PARAMETER_SCHEMA_VERSION, `${path}.schemaVersion`),
    algorithmCode: requireEnum(obj["algorithmCode"], ALGORITHM_CODES, `${path}.algorithmCode`),
    applicabilityPolicyRevisionId: requireUuid(
      obj["applicabilityPolicyRevisionId"],
      `${path}.applicabilityPolicyRevisionId`,
    ),
    tieHandling: requireConst(obj["tieHandling"], "conflict", `${path}.tieHandling`),
    mandatoryHandling: requireConst(obj["mandatoryHandling"], "never_exclude_or_waive", `${path}.mandatoryHandling`),
    optionalWaiver: requireEnum(obj["optionalWaiver"], OPTIONAL_WAIVERS, `${path}.optionalWaiver`),
    noPredicateOutcome: requireConst(obj["noPredicateOutcome"], "recorded", `${path}.noPredicateOutcome`),
  };
}

function parseScope(value: unknown): ScopeInput {
  const path = "request.payload.scope";
  const obj = asObject(value, path);
  // scope 在冻结 schema 中仍有可选维度（截断段），前瞻字段按“忽略但保留”处理，
  // 已知维度严格校验：legalEntityIds 必填且非空，其余维度可选。
  assertPresent(obj, "legalEntityIds", path);
  const scope: ScopeInput = {
    legalEntityIds: parseIdList(obj["legalEntityIds"], `${path}.legalEntityIds`, 1),
  };
  const siteIds = obj["siteIds"];
  if (siteIds !== undefined) {
    scope.siteIds = parseIdList(siteIds, `${path}.siteIds`, 0);
  }
  const itemIds = obj["itemIds"];
  if (itemIds !== undefined) {
    scope.itemIds = parseIdList(itemIds, `${path}.itemIds`, 0);
  }
  const partnerIds = obj["partnerIds"];
  if (partnerIds !== undefined) {
    scope.partnerIds = parseIdList(partnerIds, `${path}.partnerIds`, 0);
  }
  return scope;
}

function parsePayload(value: unknown): PayloadInput {
  const path = "request.payload";
  const obj = asObject(value, path);
  assertNoUnknownKeys(obj, PAYLOAD_KEYS, path);
  for (const key of PAYLOAD_REQUIRED_KEYS) {
    assertPresent(obj, key, path);
  }
  const payload: PayloadInput = {
    parameterFamily: requireConst(obj["parameterFamily"], PARAMETER_FAMILY, `${path}.parameterFamily`),
    definition: parseDefinition(obj["definition"]),
    parameters: parseParameters(obj["parameters"]),
    scope: parseScope(obj["scope"]),
  };
  const profileAdoptionId = obj["profileAdoptionId"];
  if (profileAdoptionId !== undefined) {
    payload.profileAdoptionId = requireUuid(profileAdoptionId, `${path}.profileAdoptionId`);
  }
  const engineManifestRevisionId = obj["engineManifestRevisionId"];
  if (engineManifestRevisionId !== undefined) {
    payload.engineManifestRevisionId = requireUuid(engineManifestRevisionId, `${path}.engineManifestRevisionId`);
  }
  return payload;
}

export function parseCreateDraftRequest(raw: unknown): CreateDraftRequest {
  const obj = asObject(raw, "request");
  assertNoUnknownKeys(obj, REQUEST_KEYS, "request");
  for (const key of REQUEST_KEYS) {
    assertPresent(obj, key, "request");
  }
  return {
    schemaVersion: requireConst(obj["schemaVersion"], SCHEMA_VERSION, "request.schemaVersion"),
    idempotencyKey: requireString(obj["idempotencyKey"], "request.idempotencyKey", 1, 128),
    businessDate: requireDate(obj["businessDate"], "request.businessDate"),
    reason: requireString(obj["reason"], "request.reason", 1, 2000),
    payload: parsePayload(obj["payload"]),
  };
}

export function createInMemoryDraftRepo(): DraftRepo {
  const idempotency = new Map<string, IdempotencyRecord>();
  const committedVersions = new Map<string, string>();
  return {
    async getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
      return idempotency.get(idempotencyKey);
    },
    async putIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): Promise<void> {
      idempotency.set(idempotencyKey, record);
    },
    async getCommittedVersion(ruleId: string): Promise<string | undefined> {
      return committedVersions.get(ruleId);
    },
    async putCommittedVersion(ruleId: string, committedVersion: string): Promise<void> {
      committedVersions.set(ruleId, committedVersion);
    },
  };
}

const defaultRepo: DraftRepo = createInMemoryDraftRepo();

function canonicalize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Obj)
      .filter((entry) => entry[1] !== undefined)
      .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalize(item)}`).join(",")}}`;
  }
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function formatMicros(at: Date): string {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) {
    fail("INVALID_ARGUMENT", "clock produced an invalid Date", {});
  }
  const base = at.toISOString().slice(0, 19);
  const micros = String(at.getUTCMilliseconds() * 1000).padStart(6, "0");
  return `${base}.${micros}Z`;
}

export interface CreateDraftDeps {
  repo?: DraftRepo;
  now?: () => Date;
  newId?: () => string;
}

/** service：校验后的业务编排（幂等重放 + BIGINT CAS 版本推演）。 */
export async function createDraft(rawInput: unknown, deps: CreateDraftDeps = {}): Promise<CreateDraftResponse> {
  const request = parseCreateDraftRequest(rawInput);
  const repo = deps.repo ?? defaultRepo;
  const newId = deps.newId ?? (() => randomUUID());
  const clock = deps.now ?? (() => new Date());
  const fingerprint = canonicalize(request);

  const existing = await repo.getIdempotencyRecord(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      fail("IDEMPOTENCY_KEY_CONFLICT", "idempotencyKey was already used with a different request payload", {
        idempotencyKey: request.idempotencyKey,
      });
    }
    return {
      status: "completed",
      receipt: { ...existing.response.receipt, replayed: true },
      result: { ...existing.response.result },
    };
  }

  const ruleId = request.payload.definition.id;
  const expectedVersionText = request.payload.definition.expectedVersion;
  const expectedVersion = BigInt(expectedVersionText);
  const committedVersion = await repo.getCommittedVersion(ruleId);
  if (committedVersion !== undefined && BigInt(committedVersion) !== expectedVersion) {
    fail("VERSION_CONFLICT", "definition.expectedVersion does not match the committed rule revision version", {
      ruleId,
      expectedVersion: expectedVersionText,
      committedVersion,
    });
  }

  const nextVersion = expectedVersion + BigInt(1);
  if (nextVersion > BIGINT_MAX) {
    fail("VERSION_CONFLICT", "definition.expectedVersion reached the BIGINT range limit", {
      ruleId,
      expectedVersion: expectedVersionText,
    });
  }
  const nextVersionText = nextVersion.toString();

  const receiptId = newId();
  const ruleRevisionId = newId();
  const controlObjectId = newId();

  const response: CreateDraftResponse = {
    status: "completed",
    receipt: {
      receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      completedAt: formatMicros(clock()),
      resultKind: RESULT_KIND,
      replayed: false,
      affectedObjects: [
        {
          objectType: "business_rule_revision",
          objectId: ruleRevisionId,
          revisionRef: { kind: "cas", committedVersion: nextVersionText },
        },
        {
          objectType: "rule_revision_control",
          objectId: controlObjectId,
          revisionRef: { kind: "cas", committedVersion: nextVersionText },
        },
      ],
    },
    result: { ruleRevisionId, ruleVersion: nextVersionText },
  };

  await repo.putCommittedVersion(ruleId, nextVersionText);
  await repo.putIdempotencyRecord(request.idempotencyKey, { fingerprint, response });

  return response;
}

/** handler：入参校验（parseCreateDraftRequest 内完成）+ 编排。 */
export async function handleCreateDraft(
  rawInput: unknown,
  deps: CreateDraftDeps = {},
): Promise<CreateDraftResponse> {
  return createDraft(rawInput, deps);
}

export const handler = {
  apiId: COMMAND_CODE,
  async execute(rawInput: unknown, deps: CreateDraftDeps = {}): Promise<CreateDraftResponse> {
    return createDraft(rawInput, deps);
  },
};
