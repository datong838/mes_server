/**
 * quality.restrictPieceRelease
 *
 * 片段逻辑设计 442.1 —— “限制放行”指令。
 * 单文件分层：validate（入参校验 + 错误码） → service（幂等/状态编排） → repo（内存仓储实现）。
 * 契约（冻结，只读）：cloud/contracts/schemas/quality.restrictPieceRelease.request.schema.json
 */
import { randomUUID } from "node:crypto";

export const SCHEMA_VERSION = "mes.piece-logical.design.442.1" as const;
export const ACTION_VARIANT_KEY = "AV436-01f65c9dc88cc66eaaf4" as const;
export const COMMAND_CODE = "quality.restrictPieceRelease" as const;

export type RestrictionType = "QUALITY_HOLD" | "SCRAP" | "REWORK";

export const RESTRICTION_TYPES: readonly RestrictionType[] = ["QUALITY_HOLD", "SCRAP", "REWORK"];

export type ErrorCode = "VALIDATION_ERROR" | "IDEMPOTENCY_CONFLICT" | "STATE_CONFLICT";

/** 校验并归一化后的 business 段（可选字段统一用 null 表示缺省，避免 exactOptionalPropertyTypes 歧义）。 */
export interface RestrictPieceReleaseBusiness {
  pieceId: string;
  pieceCode: string | null;
  restrictionType: RestrictionType;
  restrictionReason: string;
  operatorId: string;
  remark: string | null;
  occurredAt: string | null;
}

/** 校验后的完整请求。 */
export interface RestrictPieceReleaseRequest {
  schemaVersion: string;
  actionVariantKey: string;
  commandCode: string;
  idempotencyKey: string;
  business: RestrictPieceReleaseBusiness;
}

export interface RestrictPieceReleaseData {
  restrictionId: string;
  idempotencyKey: string;
  pieceId: string;
  pieceCode: string | null;
  releaseStatus: "RESTRICTED";
  restrictionType: RestrictionType;
  restrictionReason: string;
  operatorId: string;
  remark: string | null;
  occurredAt: string;
  restrictedAt: string;
}

export interface RestrictPieceReleaseResponse {
  code: "OK";
  schemaVersion: typeof SCHEMA_VERSION;
  commandCode: typeof COMMAND_CODE;
  data: RestrictPieceReleaseData;
}

export interface HandlerErrorBody {
  code: ErrorCode;
  message: string;
  details: string[];
}

export interface HandlerSuccessResult {
  ok: true;
  status: 200;
  body: RestrictPieceReleaseResponse;
}

export interface HandlerFailureResult {
  ok: false;
  status: number;
  body: HandlerErrorBody;
}

export type HandlerResult = HandlerSuccessResult | HandlerFailureResult;

/* ------------------------------------------------------------------ */
/* repo：幂等记录 + 片段限制状态（内存实现，可注入替换）               */
/* ------------------------------------------------------------------ */

export interface IdempotencyRecord {
  fingerprint: string;
  response: RestrictPieceReleaseResponse;
}

export interface PieceRestrictionRecord {
  restrictionId: string;
  pieceId: string;
  idempotencyKey: string;
  restrictedAt: string;
}

export class RestrictPieceReleaseStore {
  private readonly idempotencyRecords = new Map<string, IdempotencyRecord>();
  private readonly pieceRestrictions = new Map<string, PieceRestrictionRecord>();

  public getIdempotencyRecord(key: string): IdempotencyRecord | undefined {
    return this.idempotencyRecords.get(key);
  }

  public saveIdempotencyRecord(key: string, record: IdempotencyRecord): void {
    this.idempotencyRecords.set(key, record);
  }

  public getPieceRestriction(pieceId: string): PieceRestrictionRecord | undefined {
    return this.pieceRestrictions.get(pieceId);
  }

  public savePieceRestriction(record: PieceRestrictionRecord): void {
    this.pieceRestrictions.set(record.pieceId, record);
  }

  public clear(): void {
    this.idempotencyRecords.clear();
    this.pieceRestrictions.clear();
  }
}

/* ------------------------------------------------------------------ */
/* 校验层                                                             */
/* ------------------------------------------------------------------ */

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "actionVariantKey",
  "commandCode",
  "idempotencyKey",
  "business",
]);

const BUSINESS_KEYS: ReadonlySet<string> = new Set([
  "pieceId",
  "pieceCode",
  "restrictionType",
  "restrictionReason",
  "operatorId",
  "remark",
  "occurredAt",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRestrictionType(value: string): value is RestrictionType {
  return (RESTRICTION_TYPES as readonly string[]).includes(value);
}

function requireString(
  source: Record<string, unknown>,
  key: string,
  label: string,
  maxLength: number,
  details: string[],
): string | null {
  const raw = source[key];
  if (typeof raw !== "string") {
    details.push(`${label} must be a string`);
    return null;
  }
  const value = raw.trim();
  if (value.length === 0) {
    details.push(`${label} must not be empty`);
    return null;
  }
  if (value.length > maxLength) {
    details.push(`${label} must be at most ${maxLength} characters`);
    return null;
  }
  return value;
}

function optionalString(
  source: Record<string, unknown>,
  key: string,
  label: string,
  maxLength: number,
  details: string[],
): string | null {
  const raw = source[key];
  if (raw === undefined) {
    return null;
  }
  if (typeof raw !== "string") {
    details.push(`${label} must be a string`);
    return null;
  }
  const value = raw.trim();
  if (value.length === 0) {
    details.push(`${label} must not be empty`);
    return null;
  }
  if (value.length > maxLength) {
    details.push(`${label} must be at most ${maxLength} characters`);
    return null;
  }
  return value;
}

function requireConst(
  source: Record<string, unknown>,
  key: string,
  expected: string,
  details: string[],
): string | null {
  const raw = source[key];
  if (raw !== expected) {
    details.push(`${key} must equal "${expected}"`);
    return null;
  }
  return expected;
}

function validateBusiness(
  source: Record<string, unknown>,
  details: string[],
): RestrictPieceReleaseBusiness | null {
  for (const key of Object.keys(source)) {
    if (!BUSINESS_KEYS.has(key)) {
      details.push(`unexpected business field: ${key}`);
    }
  }

  const pieceId = requireString(source, "pieceId", "business.pieceId", 64, details);
  const restrictionReason = requireString(
    source,
    "restrictionReason",
    "business.restrictionReason",
    256,
    details,
  );
  const operatorId = requireString(source, "operatorId", "business.operatorId", 64, details);
  const pieceCode = optionalString(source, "pieceCode", "business.pieceCode", 64, details);
  const remark = optionalString(source, "remark", "business.remark", 512, details);
  const occurredAtRaw = optionalString(source, "occurredAt", "business.occurredAt", 64, details);

  let occurredAt: string | null = null;
  if (occurredAtRaw !== null) {
    const timestamp = Date.parse(occurredAtRaw);
    if (Number.isNaN(timestamp)) {
      details.push("business.occurredAt must be an ISO-8601 timestamp");
    } else {
      occurredAt = new Date(timestamp).toISOString();
    }
  }

  let restrictionType: RestrictionType = "QUALITY_HOLD";
  const restrictionTypeRaw = source["restrictionType"];
  if (restrictionTypeRaw !== undefined) {
    if (typeof restrictionTypeRaw !== "string" || !isRestrictionType(restrictionTypeRaw)) {
      details.push(`business.restrictionType must be one of ${RESTRICTION_TYPES.join(", ")}`);
    } else {
      restrictionType = restrictionTypeRaw;
    }
  }

  if (details.length > 0 || pieceId === null || restrictionReason === null || operatorId === null) {
    return null;
  }

  return { pieceId, pieceCode, restrictionType, restrictionReason, operatorId, remark, occurredAt };
}

type ValidationResult =
  | { ok: true; value: RestrictPieceReleaseRequest }
  | { ok: false; details: string[] };

function validateRequest(raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, details: ["request body must be a JSON object"] };
  }

  const details: string[] = [];

  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      details.push(`unexpected request field: ${key}`);
    }
  }

  const schemaVersion = requireConst(raw, "schemaVersion", SCHEMA_VERSION, details);
  const actionVariantKey = requireConst(raw, "actionVariantKey", ACTION_VARIANT_KEY, details);
  const commandCode = requireConst(raw, "commandCode", COMMAND_CODE, details);
  const idempotencyKey = requireString(raw, "idempotencyKey", "idempotencyKey", 128, details);

  const businessRaw = raw["business"];
  let business: RestrictPieceReleaseBusiness | null = null;
  if (!isPlainObject(businessRaw)) {
    details.push("business must be a JSON object");
  } else {
    business = validateBusiness(businessRaw, details);
  }

  if (
    details.length > 0 ||
    schemaVersion === null ||
    actionVariantKey === null ||
    commandCode === null ||
    idempotencyKey === null ||
    business === null
  ) {
    return {
      ok: false,
      details: details.length > 0 ? details : ["request validation failed"],
    };
  }

  return { ok: true, value: { schemaVersion, actionVariantKey, commandCode, idempotencyKey, business } };
}

function fingerprintOf(request: RestrictPieceReleaseRequest): string {
  const business = request.business;
  return JSON.stringify([
    request.schemaVersion,
    request.actionVariantKey,
    request.commandCode,
    business.pieceId,
    business.pieceCode,
    business.restrictionType,
    business.restrictionReason,
    business.operatorId,
    business.remark,
    business.occurredAt,
  ]);
}

/* ------------------------------------------------------------------ */
/* handler + service + 依赖注入                                        */
/* ------------------------------------------------------------------ */

export interface HandlerDeps {
  store: RestrictPieceReleaseStore;
  now: () => Date;
  newRestrictionId: () => string;
}

export const defaultStore = new RestrictPieceReleaseStore();

export const defaultDeps: HandlerDeps = {
  store: defaultStore,
  now: () => new Date(),
  newRestrictionId: () => `RST-${randomUUID()}`,
};

/**
 * 执行 quality.restrictPieceRelease。
 *
 * 错误码：
 * - VALIDATION_ERROR(400)：入参不满足冻结契约（常量不符、缺字段、类型/长度非法、多余字段）。
 * - IDEMPOTENCY_CONFLICT(409)：同一 idempotencyKey 携带不同业务载荷重复提交。
 * - STATE_CONFLICT(409)：同一片段已有生效的限制放行记录。
 */
export function handleRestrictPieceRelease(
  raw: unknown,
  overrides: Partial<HandlerDeps> = {},
): HandlerResult {
  const deps: HandlerDeps = { ...defaultDeps, ...overrides };

  const validation = validateRequest(raw);
  if (!validation.ok) {
    return {
      ok: false,
      status: 400,
      body: {
        code: "VALIDATION_ERROR",
        message: "request validation failed",
        details: validation.details,
      },
    };
  }

  const request = validation.value;
  const fingerprint = fingerprintOf(request);

  const cached = deps.store.getIdempotencyRecord(request.idempotencyKey);
  if (cached !== undefined) {
    if (cached.fingerprint === fingerprint) {
      return { ok: true, status: 200, body: cached.response };
    }
    return {
      ok: false,
      status: 409,
      body: {
        code: "IDEMPOTENCY_CONFLICT",
        message: "idempotencyKey was already used with a different payload",
        details: [request.idempotencyKey],
      },
    };
  }

  const existing = deps.store.getPieceRestriction(request.business.pieceId);
  if (existing !== undefined) {
    return {
      ok: false,
      status: 409,
      body: {
        code: "STATE_CONFLICT",
        message: `piece ${request.business.pieceId} already has an active release restriction`,
        details: [existing.restrictionId],
      },
    };
  }

  const restrictedAt = deps.now().toISOString();
  const restrictionId = deps.newRestrictionId();

  const response: RestrictPieceReleaseResponse = {
    code: "OK",
    schemaVersion: SCHEMA_VERSION,
    commandCode: COMMAND_CODE,
    data: {
      restrictionId,
      idempotencyKey: request.idempotencyKey,
      pieceId: request.business.pieceId,
      pieceCode: request.business.pieceCode,
      releaseStatus: "RESTRICTED",
      restrictionType: request.business.restrictionType,
      restrictionReason: request.business.restrictionReason,
      operatorId: request.business.operatorId,
      remark: request.business.remark,
      occurredAt: request.business.occurredAt ?? restrictedAt,
      restrictedAt,
    },
  };

  deps.store.saveIdempotencyRecord(request.idempotencyKey, { fingerprint, response });
  deps.store.savePieceRestriction({
    restrictionId,
    pieceId: request.business.pieceId,
    idempotencyKey: request.idempotencyKey,
    restrictedAt,
  });

  return { ok: true, status: 200, body: response };
}
