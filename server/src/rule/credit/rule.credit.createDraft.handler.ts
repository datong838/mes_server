import { createHash, randomUUID } from "node:crypto";

export const COMMAND_CODE = "rule.credit.createDraft" as const;
export const SCHEMA_VERSION = "u21-native-rule-authoring.2" as const;
export const INITIAL_RULE_VERSION = "1";

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const POSITIVE_BIGINT_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_POSITIVE_BIGINT = "9223372036854775806";
const LIMIT_AMOUNT_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;
const BUSINESS_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_SCOPE_ITEMS = 500;

export type RuleCreditDraftAggregation = "legal_entity" | "group";
export type RuleCreditDraftExposureBasis =
  | "confirmed_orders"
  | "unsettled_debt"
  | "combined_deduplicated";

export type RuleCreditCreateDraftErrorCode =
  | "INVALID_ARGUMENT"
  | "IDEMPOTENCY_CONFLICT"
  | "VERSION_CONFLICT";

export class RuleCreditCreateDraftError extends Error {
  readonly code: RuleCreditCreateDraftErrorCode;
  readonly details: readonly string[];

  constructor(code: RuleCreditCreateDraftErrorCode, message: string, details: readonly string[] = []) {
    super(message);
    this.name = "RuleCreditCreateDraftError";
    this.code = code;
    this.details = details;
  }
}

export interface CreditDefinition {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface CreditParameters {
  readonly currencyCode: string;
  readonly limitAmount: string;
  readonly aggregation: RuleCreditDraftAggregation;
  readonly exposureBasis: RuleCreditDraftExposureBasis;
  readonly paymentTermsDays: number;
  readonly exceptionMaximumDays: number;
}

export interface CreditScope {
  readonly [family: string]: readonly string[];
}

export interface CreditDraftPayload {
  readonly parameterFamily: "credit";
  readonly definition: CreditDefinition;
  readonly parameters: CreditParameters;
  readonly scope: CreditScope;
  readonly profileAdoptionId?: string;
  readonly engineManifestRevisionId?: string;
}

export interface ValidatedCreateDraftCommand {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: CreditDraftPayload;
}

export interface AffectedObject {
  readonly objectType: "business_rule_revision" | "rule_revision_control";
  readonly objectId: string;
  readonly revisionRef: { readonly kind: "cas"; readonly committedVersion: string };
}

export interface RuleCreditCreateDraftResponse {
  readonly status: "completed";
  readonly receipt: {
    readonly receiptId: string;
    readonly commandCode: typeof COMMAND_CODE;
    readonly idempotencyKey: string;
    readonly completedAt: string;
    readonly resultKind: "native_rule_authored";
    readonly replayed: boolean;
    readonly affectedObjects: readonly AffectedObject[];
  };
  readonly result: {
    readonly ruleRevisionId: string;
    readonly ruleVersion: string;
  };
}

export interface StoredCommandRecord {
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly response: RuleCreditCreateDraftResponse;
}

export interface CommitRevisionInput {
  readonly ruleId: string;
  readonly expectedVersion: string;
  readonly nextVersion: string;
}

export interface CommitRevisionResult {
  readonly ruleRevisionId: string;
  readonly ruleRevisionControlId: string;
  readonly ruleVersion: string;
  readonly controlVersion: string;
}

export interface RuleCreditDraftRepository {
  findCommand(idempotencyKey: string): Promise<StoredCommandRecord | undefined>;
  saveCommand(record: StoredCommandRecord): Promise<void>;
  readCommittedVersion(ruleId: string): Promise<string | undefined>;
  commitRevision(input: CommitRevisionInput): Promise<CommitRevisionResult>;
}

export interface InMemoryRepositoryOptions {
  readonly newId?: () => string;
}

export function createInMemoryCreditDraftRepository(
  options: InMemoryRepositoryOptions = {},
): RuleCreditDraftRepository {
  const newId = options.newId ?? randomUUID;
  const commands = new Map<string, StoredCommandRecord>();
  const ruleVersions = new Map<string, string>();

  return {
    async findCommand(idempotencyKey: string): Promise<StoredCommandRecord | undefined> {
      return commands.get(idempotencyKey);
    },
    async saveCommand(record: StoredCommandRecord): Promise<void> {
      commands.set(record.idempotencyKey, record);
    },
    async readCommittedVersion(ruleId: string): Promise<string | undefined> {
      return ruleVersions.get(ruleId);
    },
    async commitRevision(input: CommitRevisionInput): Promise<CommitRevisionResult> {
      const current = ruleVersions.get(input.ruleId) ?? INITIAL_RULE_VERSION;
      if (current !== input.expectedVersion) {
        throw new RuleCreditCreateDraftError(
          "VERSION_CONFLICT",
          `规则版本冲突: 期望 ${input.expectedVersion}, 当前 ${current}`,
          [`${input.ruleId}@${input.expectedVersion}`, `current=${current}`],
        );
      }
      const ruleRevisionId = newId();
      const ruleRevisionControlId = newId();
      ruleVersions.set(input.ruleId, input.nextVersion);
      return {
        ruleRevisionId,
        ruleRevisionControlId,
        ruleVersion: input.nextVersion,
        controlVersion: input.nextVersion,
      };
    },
  };
}

export interface RuleCreditCreateDraftHandlerDeps {
  readonly repository: RuleCreditDraftRepository;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export type RuleCreditCreateDraftHandler = (input: unknown) => Promise<RuleCreditCreateDraftResponse>;

export function createRuleCreditCreateDraftHandler(
  deps: RuleCreditCreateDraftHandlerDeps,
): RuleCreditCreateDraftHandler {
  const now = deps.now ?? ((): Date => new Date());
  const newId = deps.newId ?? randomUUID;

  return async function handle(input: unknown): Promise<RuleCreditCreateDraftResponse> {
    const command = validateCreateDraftRequest(input);
    const fingerprint = fingerprintOf(command);

    const existing = await deps.repository.findCommand(command.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new RuleCreditCreateDraftError(
          "IDEMPOTENCY_CONFLICT",
          `幂等键 ${command.idempotencyKey} 已被不同请求负载使用`,
          [command.idempotencyKey],
        );
      }
      return {
        status: existing.response.status,
        receipt: {
          ...existing.response.receipt,
          replayed: true,
          affectedObjects: existing.response.receipt.affectedObjects.map((object) => ({
            objectType: object.objectType,
            objectId: object.objectId,
            revisionRef: {
              kind: object.revisionRef.kind,
              committedVersion: object.revisionRef.committedVersion,
            },
          })),
        },
        result: { ...existing.response.result },
      };
    }

    const ruleId = command.payload.definition.id;
    const expectedVersion = command.payload.definition.expectedVersion;
    const committed = await deps.repository.readCommittedVersion(ruleId);
    const currentVersion = committed ?? INITIAL_RULE_VERSION;
    if (currentVersion !== expectedVersion) {
      throw new RuleCreditCreateDraftError(
        "VERSION_CONFLICT",
        `规则版本冲突: 期望 ${expectedVersion}, 当前 ${currentVersion}`,
        [ruleId, `expected=${expectedVersion}`, `current=${currentVersion}`],
      );
    }

    const nextVersion = (BigInt(currentVersion) + 1n).toString();
    if (!isPositiveBigintString(nextVersion)) {
      throw new RuleCreditCreateDraftError("VERSION_CONFLICT", "规则版本已超出 BIGINT 上限", [ruleId]);
    }

    const commit = await deps.repository.commitRevision({ ruleId, expectedVersion, nextVersion });

    const response: RuleCreditCreateDraftResponse = {
      status: "completed",
      receipt: {
        receiptId: newId(),
        commandCode: COMMAND_CODE,
        idempotencyKey: command.idempotencyKey,
        completedAt: formatCompletedAt(now()),
        resultKind: "native_rule_authored",
        replayed: false,
        affectedObjects: [
          {
            objectType: "business_rule_revision",
            objectId: commit.ruleRevisionId,
            revisionRef: { kind: "cas", committedVersion: commit.ruleVersion },
          },
          {
            objectType: "rule_revision_control",
            objectId: commit.ruleRevisionControlId,
            revisionRef: { kind: "cas", committedVersion: commit.controlVersion },
          },
        ],
      },
      result: {
        ruleRevisionId: commit.ruleRevisionId,
        ruleVersion: commit.ruleVersion,
      },
    };

    await deps.repository.saveCommand({
      idempotencyKey: command.idempotencyKey,
      fingerprint,
      response,
    });

    return response;
  };
}

export function validateCreateDraftRequest(input: unknown): ValidatedCreateDraftCommand {
  if (!isPlainObject(input)) {
    throw new RuleCreditCreateDraftError("INVALID_ARGUMENT", "请求体必须是 JSON 对象", ["$"]);
  }

  const errors: string[] = [];

  if (input["schemaVersion"] !== SCHEMA_VERSION) {
    errors.push(`$.schemaVersion 必须等于 ${SCHEMA_VERSION}`);
  }

  const idempotencyKey = readString(input["idempotencyKey"], "$.idempotencyKey", 1, 128, errors);
  const businessDate = readString(input["businessDate"], "$.businessDate", 1, 10, errors);
  if (businessDate !== undefined && !isBusinessDate(businessDate)) {
    errors.push("$.businessDate 必须是真实存在的 yyyy-MM-dd 日期");
  }
  const reason = readString(input["reason"], "$.reason", 1, 2000, errors);

  let definition: CreditDefinition | undefined;
  let parameters: CreditParameters | undefined;
  let scope: CreditScope | undefined;
  let profileAdoptionId: string | undefined;
  let engineManifestRevisionId: string | undefined;

  const rawPayload = input["payload"];
  if (!isPlainObject(rawPayload)) {
    errors.push("$.payload 必须是 JSON 对象");
  } else {
    if (rawPayload["parameterFamily"] !== "credit") {
      errors.push("$.payload.parameterFamily 必须等于 credit");
    }
    definition = readDefinition(rawPayload["definition"], errors);
    parameters = readParameters(rawPayload["parameters"], errors);
    scope = readScope(rawPayload["scope"], errors);

    const rawProfile = rawPayload["profileAdoptionId"];
    if (rawProfile !== undefined) {
      if (typeof rawProfile !== "string" || !UUID_PATTERN.test(rawProfile)) {
        errors.push("$.payload.profileAdoptionId 必须是 UUID");
      } else {
        profileAdoptionId = rawProfile;
      }
    }

    const rawManifest = rawPayload["engineManifestRevisionId"];
    if (rawManifest !== undefined) {
      if (typeof rawManifest !== "string" || !UUID_PATTERN.test(rawManifest)) {
        errors.push("$.payload.engineManifestRevisionId 必须是 UUID");
      } else {
        engineManifestRevisionId = rawManifest;
      }
    }
  }

  if (errors.length > 0) {
    const first = errors[0] ?? "请求参数非法";
    throw new RuleCreditCreateDraftError("INVALID_ARGUMENT", `请求参数非法: ${first}`, errors);
  }

  if (
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    definition === undefined ||
    parameters === undefined ||
    scope === undefined
  ) {
    throw new RuleCreditCreateDraftError("INVALID_ARGUMENT", "请求参数非法", ["$"]);
  }

  const payload: CreditDraftPayload = {
    parameterFamily: "credit",
    definition,
    parameters,
    scope,
    ...(profileAdoptionId === undefined ? {} : { profileAdoptionId }),
    ...(engineManifestRevisionId === undefined ? {} : { engineManifestRevisionId }),
  };

  return { schemaVersion: SCHEMA_VERSION, idempotencyKey, businessDate, reason, payload };
}

function readDefinition(value: unknown, errors: string[]): CreditDefinition | undefined {
  if (!isPlainObject(value)) {
    errors.push("$.payload.definition 必须是 JSON 对象");
    return undefined;
  }
  rejectUnknownKeys(value, "$.payload.definition", ["id", "expectedVersion"], errors);

  const id = value["id"];
  const expectedVersion = value["expectedVersion"];
  const idOk = typeof id === "string" && UUID_PATTERN.test(id);
  const versionOk = typeof expectedVersion === "string" && isPositiveBigintString(expectedVersion);
  if (!idOk) errors.push("$.payload.definition.id 必须是 UUID");
  if (!versionOk) errors.push("$.payload.definition.expectedVersion 必须是正 BIGINT 十进制字符串");
  if (!idOk || !versionOk) return undefined;
  return { id: id as string, expectedVersion: expectedVersion as string };
}

function readParameters(value: unknown, errors: string[]): CreditParameters | undefined {
  if (!isPlainObject(value)) {
    errors.push("$.payload.parameters 必须是 JSON 对象");
    return undefined;
  }
  rejectUnknownKeys(
    value,
    "$.payload.parameters",
    ["currencyCode", "limitAmount", "aggregation", "exposureBasis", "paymentTermsDays", "exceptionMaximumDays"],
    errors,
  );

  const currencyCode = value["currencyCode"];
  const limitAmount = value["limitAmount"];
  const aggregation = value["aggregation"];
  const exposureBasis = value["exposureBasis"];
  const paymentTermsDays = value["paymentTermsDays"];
  const exceptionMaximumDays = value["exceptionMaximumDays"];

  const currencyOk = typeof currencyCode === "string" && CURRENCY_CODE_PATTERN.test(currencyCode);
  const amountOk = typeof limitAmount === "string" && LIMIT_AMOUNT_PATTERN.test(limitAmount);
  const aggregationOk = aggregation === "legal_entity" || aggregation === "group";
  const exposureOk =
    exposureBasis === "confirmed_orders" ||
    exposureBasis === "unsettled_debt" ||
    exposureBasis === "combined_deduplicated";
  const paymentOk = isNonNegativeInteger(paymentTermsDays);
  const exceptionOk = isNonNegativeInteger(exceptionMaximumDays);

  if (!currencyOk) errors.push("$.payload.parameters.currencyCode 必须是 3 位大写货币代码");
  if (!amountOk) errors.push("$.payload.parameters.limitAmount 必须是非负 numeric(20,6) 十进制字符串");
  if (!aggregationOk) errors.push("$.payload.parameters.aggregation 必须是 legal_entity 或 group");
  if (!exposureOk) {
    errors.push("$.payload.parameters.exposureBasis 必须是 confirmed_orders / unsettled_debt / combined_deduplicated");
  }
  if (!paymentOk) errors.push("$.payload.parameters.paymentTermsDays 必须是非负整数");
  if (!exceptionOk) errors.push("$.payload.parameters.exceptionMaximumDays 必须是非负整数");

  if (!currencyOk || !amountOk || !aggregationOk || !exposureOk || !paymentOk || !exceptionOk) {
    return undefined;
  }

  return {
    currencyCode: currencyCode as string,
    limitAmount: limitAmount as string,
    aggregation: aggregation as RuleCreditDraftAggregation,
    exposureBasis: exposureBasis as RuleCreditDraftExposureBasis,
    paymentTermsDays: paymentTermsDays as number,
    exceptionMaximumDays: exceptionMaximumDays as number,
  };
}

function readScope(value: unknown, errors: string[]): CreditScope | undefined {
  if (!isPlainObject(value)) {
    errors.push("$.payload.scope 必须是 JSON 对象");
    return undefined;
  }
  const scope: Record<string, readonly string[]> = {};
  if (!Object.prototype.hasOwnProperty.call(value, "legalEntityIds")) {
    errors.push("$.payload.scope.legalEntityIds 为必填");
  }
  for (const [family, raw] of Object.entries(value)) {
    const minItems = family === "legalEntityIds" ? 1 : 0;
    scope[family] = readUuidArray(raw, `$.payload.scope.${family}`, minItems, errors);
  }
  return scope;
}

function readUuidArray(
  value: unknown,
  path: string,
  minItems: number,
  errors: string[],
): readonly string[] {
  if (!Array.isArray(value)) {
    errors.push(`${path} 必须是 UUID 数组`);
    return [];
  }
  if (value.length < minItems) {
    errors.push(`${path} 至少需要 ${minItems} 个元素`);
  }
  if (value.length > MAX_SCOPE_ITEMS) {
    errors.push(`${path} 最多允许 ${MAX_SCOPE_ITEMS} 个元素`);
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item: unknown = value[index];
    if (typeof item !== "string" || !UUID_PATTERN.test(item)) {
      errors.push(`${path}[${index}] 必须是 UUID`);
      continue;
    }
    if (seen.has(item)) {
      errors.push(`${path}[${index}] 重复的 UUID: ${item}`);
      continue;
    }
    seen.add(item);
    normalized.push(item);
  }
  return normalized;
}

function readString(
  value: unknown,
  path: string,
  minLength: number,
  maxLength: number,
  errors: string[],
): string | undefined {
  if (typeof value !== "string") {
    errors.push(`${path} 必须是字符串`);
    return undefined;
  }
  if (value.length < minLength || value.length > maxLength) {
    errors.push(`${path} 长度必须在 ${minLength}..${maxLength} 之间`);
    return undefined;
  }
  return value;
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  path: string,
  allowed: readonly string[],
  errors: string[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      errors.push(`${path}.${key} 不是允许的字段`);
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveBigintString(value: string): boolean {
  if (!POSITIVE_BIGINT_PATTERN.test(value)) return false;
  if (value.length < 19) return true;
  return value <= MAX_POSITIVE_BIGINT;
}

function isBusinessDate(value: string): boolean {
  const match = BUSINESS_DATE_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 9999) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
  );
}

function formatCompletedAt(date: Date): string {
  const iso = date.toISOString();
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{3})Z$/.exec(iso);
  if (match === null) {
    throw new RuleCreditCreateDraftError("INVALID_ARGUMENT", `无法格式化时间戳: ${iso}`, [iso]);
  }
  const base = match[1] ?? "1970-01-01T00:00:00";
  const millis = match[2] ?? "000";
  return `${base}.${millis}000Z`;
}

function fingerprintOf(command: ValidatedCreateDraftCommand): string {
  const comparable: Record<string, unknown> = {
    schemaVersion: command.schemaVersion,
    businessDate: command.businessDate,
    reason: command.reason,
    payload: command.payload,
  };
  return createHash("sha256").update(stableStringify(comparable)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter((entry) => entry[1] !== undefined)
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  const body = entries.map((entry) => `${JSON.stringify(entry[0])}:${stableStringify(entry[1])}`).join(",");
  return `{${body}}`;
}
