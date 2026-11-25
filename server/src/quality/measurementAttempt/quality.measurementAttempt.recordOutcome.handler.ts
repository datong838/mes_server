import { randomUUID } from "node:crypto";

/** 冻结契约中的 api_id。 */
export const COMMAND_CODE = "quality.measurementAttempt.recordOutcome" as const;
/** 冻结契约中的 schemaVersion 常量。 */
export const SCHEMA_VERSION = "u21-physical-sampling.1" as const;
/** 回执 resultKind。 */
export const RESULT_KIND = "measurement_outcome_recorded" as const;
/** PostgreSQL BIGINT 上界：版本号十进制字符串必须落在 (0, MAX_BIGINT]。 */
export const MAX_BIGINT = 9223372036854775807n;
/** 契约 pieceEffects maxItems。 */
export const MAX_PIECE_EFFECTS = 500;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
export const MAX_REASON_LENGTH = 2000;

export type PhysicalEffect = "not_started" | "none" | "consumed" | "damaged" | "unknown";
export const PHYSICAL_EFFECTS: readonly PhysicalEffect[] = [
  "not_started",
  "none",
  "consumed",
  "damaged",
  "unknown",
];

export type OperatorIdentityState = "confirmed" | "unknown" | "not_started";
export const OPERATOR_IDENTITY_STATES: readonly OperatorIdentityState[] = [
  "confirmed",
  "unknown",
  "not_started",
];

export type ObjectType =
  | "quality_sample_piece_control"
  | "quality_sampling_collection_control"
  | "quality_measurement_attempt_control"
  | "approval_command_binding";

export type ErrorCode = "INVALID_ARGUMENT" | "IDEMPOTENCY_CONFLICT" | "VERSION_CONFLICT";

/** 领域错误：携带稳定错误码与字段级明细，供上层映射到 HTTP/契约错误体。 */
export class QualityCommandError extends Error {
  readonly code: ErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "QualityCommandError";
    this.code = code;
    this.details = details;
  }
}

export interface AttemptControl {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface PreviousOutcome {
  readonly id: string;
  readonly revisionNo: number;
}

export interface PieceActors {
  readonly actualReporterId: string;
  readonly actualOperatorId: string | null;
  readonly operatorIdentityState: OperatorIdentityState;
}

export interface PieceEffect {
  readonly attemptPieceId: string;
  readonly pieceId: string;
  readonly previousOutcome: PreviousOutcome | null;
  readonly physicalEffect: PhysicalEffect;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly observedAt: string;
  readonly actors: PieceActors;
}

export interface RecordOutcomePayload {
  readonly attemptControl: AttemptControl;
  readonly sourceInputRevisionId: string;
  readonly actualStateOperatorId: string;
  readonly pieceEffects: readonly PieceEffect[];
}

export interface RecordOutcomeRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: RecordOutcomePayload;
}

export interface RevisionRef {
  readonly kind: "cas";
  readonly committedVersion: string;
}

export interface AffectedObject {
  readonly objectType: ObjectType;
  readonly objectId: string;
  readonly revisionRef: RevisionRef;
}

export interface Receipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: typeof RESULT_KIND;
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObject[];
}

export interface PieceOutcomeResult {
  readonly attemptPieceId: string;
  readonly pieceId: string;
  readonly physicalEffect: PhysicalEffect;
  readonly revisionRef: RevisionRef;
}

export interface AttemptOutcomeResult {
  readonly attemptId: string;
  readonly controlId: string;
  readonly version: string;
  readonly outcome: "recorded";
}

export interface RecordOutcomeResult {
  readonly attempt: AttemptOutcomeResult;
  readonly pieces: readonly PieceOutcomeResult[];
}

export interface RecordOutcomeResponse {
  readonly status: "completed";
  readonly receipt: Receipt;
  readonly result: RecordOutcomeResult;
}

export interface StoredCommand {
  readonly fingerprint: string;
  readonly response: RecordOutcomeResponse;
}

/**
 * 数据访问层（repo）：幂等台账 + attempt 控制记录版本表。
 * 真实环境替换为 PG 实现，语义保持一致。
 */
export class OutcomeStore {
  private readonly commands = new Map<string, StoredCommand>();
  private readonly attemptVersions = new Map<string, string>();

  find(idempotencyKey: string): StoredCommand | undefined {
    return this.commands.get(idempotencyKey);
  }

  save(idempotencyKey: string, command: StoredCommand): void {
    this.commands.set(idempotencyKey, command);
  }

  readAttemptVersion(attemptControlId: string): string | undefined {
    return this.attemptVersions.get(attemptControlId);
  }

  writeAttemptVersion(attemptControlId: string, version: string): void {
    this.attemptVersions.set(attemptControlId, version);
  }
}

export interface Clock {
  now(): Date;
}

export interface IdSource {
  uuid(): string;
}

export interface HandlerDeps {
  readonly store: OutcomeStore;
  readonly clock: Clock;
  readonly ids: IdSource;
}

export interface RecordOutcomeHandler {
  handle(raw: unknown): RecordOutcomeResponse;
  readonly store: OutcomeStore;
}

const systemClock: Clock = { now: () => new Date() };
const systemIds: IdSource = { uuid: () => randomUUID() };

function normalizeDeps(overrides: Partial<HandlerDeps>): HandlerDeps {
  return {
    store: overrides.store ?? new OutcomeStore(),
    clock: overrides.clock ?? systemClock,
    ids: overrides.ids ?? systemIds,
  };
}

/** 工厂：每次调用持有一个独立 store，便于进程内测试与依赖注入。 */
export function createRecordOutcomeHandler(overrides: Partial<HandlerDeps> = {}): RecordOutcomeHandler {
  const deps = normalizeDeps(overrides);
  return {
    handle: (raw: unknown) => execute(raw, deps),
    store: deps.store,
  };
}

/** 无状态便捷入口（每次调用新建 store，仅适合单次执行）。 */
export function recordOutcome(raw: unknown, overrides: Partial<HandlerDeps> = {}): RecordOutcomeResponse {
  return execute(raw, normalizeDeps(overrides));
}

/* ------------------------------------------------------------- handler */

function execute(raw: unknown, deps: HandlerDeps): RecordOutcomeResponse {
  const request = parseRequest(raw);
  const fingerprint = stableStringify({
    businessDate: request.businessDate,
    reason: request.reason,
    payload: request.payload,
  });

  const existing = deps.store.find(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new QualityCommandError(
        "IDEMPOTENCY_CONFLICT",
        `idempotencyKey ${request.idempotencyKey} 已被不同业务载荷使用`,
        { idempotencyKey: request.idempotencyKey },
      );
    }
    return {
      status: "completed",
      receipt: { ...existing.response.receipt, replayed: true },
      result: existing.response.result,
    };
  }

  const attemptControl = request.payload.attemptControl;
  const currentVersion = deps.store.readAttemptVersion(attemptControl.id);
  if (currentVersion !== undefined && currentVersion !== attemptControl.expectedVersion) {
    throw new QualityCommandError(
      "VERSION_CONFLICT",
      `measurement attempt control ${attemptControl.id} 当前版本为 ${currentVersion}，提交的 expectedVersion 为 ${attemptControl.expectedVersion}`,
      {
        attemptControlId: attemptControl.id,
        expectedVersion: attemptControl.expectedVersion,
        actualVersion: currentVersion,
      },
    );
  }

  const committedVersion = incrementBigint(attemptControl.expectedVersion);
  const pieceResults: PieceOutcomeResult[] = request.payload.pieceEffects.map((effect) => {
    const baseVersion = effect.previousOutcome === null ? "0" : String(effect.previousOutcome.revisionNo);
    return {
      attemptPieceId: effect.attemptPieceId,
      pieceId: effect.pieceId,
      physicalEffect: effect.physicalEffect,
      revisionRef: { kind: "cas", committedVersion: incrementBigint(baseVersion) },
    };
  });

  const affectedObjects: AffectedObject[] = [
    {
      objectType: "quality_measurement_attempt_control",
      objectId: attemptControl.id,
      revisionRef: { kind: "cas", committedVersion },
    },
    ...pieceResults.map((piece) => ({
      objectType: "quality_sample_piece_control" as const,
      objectId: piece.pieceId,
      revisionRef: piece.revisionRef,
    })),
  ];

  const response: RecordOutcomeResponse = {
    status: "completed",
    receipt: {
      receiptId: deps.ids.uuid(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      resultKind: RESULT_KIND,
      completedAt: formatInstant(deps.clock.now()),
      replayed: false,
      affectedObjects,
    },
    result: {
      attempt: {
        attemptId: attemptControl.id,
        controlId: attemptControl.id,
        version: committedVersion,
        outcome: "recorded",
      },
      pieces: pieceResults,
    },
  };

  deps.store.save(request.idempotencyKey, { fingerprint, response });
  deps.store.writeAttemptVersion(attemptControl.id, committedVersion);
  return response;
}

/* ------------------------------------------------------------- 校验层 */

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const LOCAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const BIGINT_DECIMAL_RE = /^[1-9]\d{0,18}$/;

function fail(field: string, message: string): never {
  throw new QualityCommandError("INVALID_ARGUMENT", `${field}: ${message}`, { field });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    fail(path, "必须是对象");
  }
  return value;
}

function assertString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== "string") {
    fail(path, "必须是字符串");
  }
  if (value.length < minLength || value.length > maxLength) {
    fail(path, `长度必须在 ${minLength} 与 ${maxLength} 之间`);
  }
  return value;
}

function assertUuid(value: unknown, path: string): string {
  const text = assertString(value, path, 36, 36);
  if (!UUID_RE.test(text)) {
    fail(path, "必须是 UUID");
  }
  return text;
}

function assertBigintDecimal(value: unknown, path: string): string {
  const text = assertString(value, path, 1, 19);
  if (!BIGINT_DECIMAL_RE.test(text)) {
    fail(path, "必须是正整数 BIGINT 十进制字符串（不接受 0 与 JS number）");
  }
  let parsed: bigint;
  try {
    parsed = BigInt(text);
  } catch {
    fail(path, "必须是正整数 BIGINT 十进制字符串");
  }
  if (parsed > MAX_BIGINT) {
    fail(path, `超出 BIGINT 上界 ${MAX_BIGINT.toString()}`);
  }
  return text;
}

function assertBusinessDate(value: unknown, path: string): string {
  const text = assertString(value, path, 10, 10);
  if (!LOCAL_DATE_RE.test(text)) {
    fail(path, "必须是 YYYY-MM-DD 格式的业务日期");
  }
  const [yearText, monthText, dayText] = text.split("-");
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    fail(path, "不是有效的日历日期");
  }
  return text;
}

function assertTimestamp(value: unknown, path: string): string {
  const text = assertString(value, path, 27, 27);
  if (!TIMESTAMP_RE.test(text)) {
    fail(path, "必须是微秒精度 RFC3339 时间戳（YYYY-MM-DDTHH:MM:SS.ffffffZ）");
  }
  return text;
}

function assertNullableTimestamp(value: unknown, path: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return assertTimestamp(value, path);
}

function assertEnum<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  if (typeof value !== "string") {
    fail(path, `必须是以下取值之一：${allowed.join(", ")}`);
  }
  if (!(allowed as readonly string[]).includes(value)) {
    fail(path, `必须是以下取值之一：${allowed.join(", ")}`);
  }
  return value as T;
}

function parsePreviousOutcome(raw: unknown, path: string): PreviousOutcome | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const record = assertRecord(raw, path);
  const revisionNoRaw = record["revisionNo"];
  if (
    typeof revisionNoRaw !== "number" ||
    !Number.isInteger(revisionNoRaw) ||
    revisionNoRaw < 1 ||
    revisionNoRaw > 2147483647
  ) {
    fail(`${path}.revisionNo`, "必须是 1..2147483647 之间的整数");
  }
  return { id: assertUuid(record["id"], `${path}.id`), revisionNo: revisionNoRaw };
}

function parseActors(raw: unknown, path: string): PieceActors {
  const record = assertRecord(raw, path);
  const operatorRaw = record["actualOperatorId"];
  const actualOperatorId =
    operatorRaw === null || operatorRaw === undefined
      ? null
      : assertUuid(operatorRaw, `${path}.actualOperatorId`);
  return {
    actualReporterId: assertUuid(record["actualReporterId"], `${path}.actualReporterId`),
    actualOperatorId,
    operatorIdentityState: assertEnum(
      record["operatorIdentityState"],
      OPERATOR_IDENTITY_STATES,
      `${path}.operatorIdentityState`,
    ),
  };
}

function parsePieceEffect(raw: unknown, path: string): PieceEffect {
  const record = assertRecord(raw, path);
  const startedAt = assertNullableTimestamp(record["startedAt"], `${path}.startedAt`);
  const finishedAt = assertNullableTimestamp(record["finishedAt"], `${path}.finishedAt`);
  if (startedAt !== null && finishedAt !== null && startedAt > finishedAt) {
    fail(`${path}.finishedAt`, "不得早于 startedAt");
  }
  return {
    attemptPieceId: assertUuid(record["attemptPieceId"], `${path}.attemptPieceId`),
    pieceId: assertUuid(record["pieceId"], `${path}.pieceId`),
    previousOutcome: parsePreviousOutcome(record["previousOutcome"], `${path}.previousOutcome`),
    physicalEffect: assertEnum(record["physicalEffect"], PHYSICAL_EFFECTS, `${path}.physicalEffect`),
    startedAt,
    finishedAt,
    observedAt: assertTimestamp(record["observedAt"], `${path}.observedAt`),
    actors: parseActors(record["actors"], `${path}.actors`),
  };
}

function parseRequest(raw: unknown): RecordOutcomeRequest {
  const root = assertRecord(raw, "request");

  if (root["schemaVersion"] !== SCHEMA_VERSION) {
    fail("schemaVersion", `必须等于 ${SCHEMA_VERSION}`);
  }

  const idempotencyKey = assertString(
    root["idempotencyKey"],
    "idempotencyKey",
    1,
    MAX_IDEMPOTENCY_KEY_LENGTH,
  );
  const businessDate = assertBusinessDate(root["businessDate"], "businessDate");
  const reason = assertString(root["reason"], "reason", 1, MAX_REASON_LENGTH);

  const payloadRecord = assertRecord(root["payload"], "payload");
  const attemptControlRecord = assertRecord(payloadRecord["attemptControl"], "payload.attemptControl");
  const attemptControl: AttemptControl = {
    id: assertUuid(attemptControlRecord["id"], "payload.attemptControl.id"),
    expectedVersion: assertBigintDecimal(
      attemptControlRecord["expectedVersion"],
      "payload.attemptControl.expectedVersion",
    ),
  };

  const sourceInputRevisionId = assertUuid(
    payloadRecord["sourceInputRevisionId"],
    "payload.sourceInputRevisionId",
  );
  const actualStateOperatorId = assertUuid(
    payloadRecord["actualStateOperatorId"],
    "payload.actualStateOperatorId",
  );

  const pieceEffectsRaw = payloadRecord["pieceEffects"];
  if (!Array.isArray(pieceEffectsRaw)) {
    fail("payload.pieceEffects", "必须是数组");
  }
  const items = pieceEffectsRaw as unknown[];
  if (items.length < 1 || items.length > MAX_PIECE_EFFECTS) {
    fail("payload.pieceEffects", `条目数必须在 1 与 ${MAX_PIECE_EFFECTS} 之间`);
  }

  const pieceEffects: PieceEffect[] = items.map((item, index) =>
    parsePieceEffect(item, `payload.pieceEffects[${index}]`),
  );

  const seenPieceIds = new Set<string>();
  const seenAttemptPieceIds = new Set<string>();
  for (const effect of pieceEffects) {
    if (seenPieceIds.has(effect.pieceId)) {
      fail("payload.pieceEffects", `pieceId 重复：${effect.pieceId}`);
    }
    seenPieceIds.add(effect.pieceId);
    if (seenAttemptPieceIds.has(effect.attemptPieceId)) {
      fail("payload.pieceEffects", `attemptPieceId 重复：${effect.attemptPieceId}`);
    }
    seenAttemptPieceIds.add(effect.attemptPieceId);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: { attemptControl, sourceInputRevisionId, actualStateOperatorId, pieceEffects },
  };
}

/* ------------------------------------------------------------- 工具函数 */

function incrementBigint(value: string): string {
  const next = BigInt(value) + 1n;
  if (next > MAX_BIGINT) {
    fail("version", `版本号自增后超出 BIGINT 上界 ${MAX_BIGINT.toString()}`);
  }
  return next.toString();
}

function formatInstant(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    fail("clock", "时钟返回了非法时间");
  }
  const iso = date.toISOString();
  const dot = iso.indexOf(".");
  const seconds = iso.slice(0, dot);
  const millis = iso.slice(dot + 1, iso.length - 1);
  return `${seconds}.${millis.padEnd(3, "0")}000Z`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${parts.join(",")}}`;
}
