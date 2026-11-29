/**
 * master.uom.createDraft — 计量单位建立变更草稿（U21 契约）
 *
 * 分层：
 *  - handler：入参校验（对齐冻结 request schema）+ 编排 + HTTP 错误码映射
 *  - service：业务规则（幂等、证据/政策修订校验、版本冲突、草稿版本推导）
 *  - repo：内存数据访问（计量单位、证据修订、政策修订、幂等记录）
 */
import { createHash, randomUUID } from "node:crypto";

export const COMMAND_CODE = "master.uom.createDraft" as const;
export const SCHEMA_VERSION = "u21-core.1" as const;
export const DRAFT_OBJECT_TYPE = "master.uom.draft" as const;

export type Dimension = "mass" | "length" | "count" | "volume" | "time" | "energy";
export type ChangeKind = "create" | "amend";

export const DIMENSIONS: readonly Dimension[] = [
  "mass",
  "length",
  "count",
  "volume",
  "time",
  "energy",
];

/* ------------------------------------------------------------------ 契约类型 */

export interface DraftFields {
  readonly code: string;
  readonly name: string;
  readonly dimension: Dimension;
  readonly scaleDigits: number;
}

export interface DraftTarget {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface CreateDraftPayload {
  readonly target?: DraftTarget;
  readonly fields: DraftFields;
  readonly sourceEvidenceRevisionIds: readonly string[];
  readonly policyRevisionId: string;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef?: string;
  readonly dependencySnapshotId?: string;
  readonly payload: CreateDraftPayload;
}

export interface AffectedObject {
  readonly objectType: string;
  readonly objectId: string;
  readonly version: number;
}

export interface CommandReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: "draft";
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObject[];
}

export interface DraftResult {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly changeKind: ChangeKind;
}

export interface CreateDraftResponse {
  readonly status: "completed";
  readonly receipt: CommandReceipt;
  readonly result: DraftResult;
}

/* ------------------------------------------------------------------ 错误模型 */

export type CommandErrorCode =
  | "INVALID_REQUEST"
  | "IDEMPOTENCY_KEY_CONFLICT"
  | "POLICY_REVISION_NOT_FOUND"
  | "EVIDENCE_REVISION_NOT_ACCESSIBLE"
  | "TARGET_NOT_FOUND"
  | "TARGET_VERSION_CONFLICT"
  | "UNIT_CODE_DUPLICATED";

export interface CommandError {
  readonly code: CommandErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: CommandError };

function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

function fail<T>(
  code: CommandErrorCode,
  message: string,
  details?: Record<string, unknown>,
): Result<T> {
  return details === undefined
    ? { ok: false, error: { code, message } }
    : { ok: false, error: { code, message, details } };
}

/* ------------------------------------------------------------------ 入参校验 */

const TOP_LEVEL_KEYS: readonly string[] = [
  "schemaVersion",
  "idempotencyKey",
  "businessDate",
  "reason",
  "approvalRef",
  "dependencySnapshotId",
  "payload",
];

const PAYLOAD_KEYS: readonly string[] = [
  "target",
  "fields",
  "sourceEvidenceRevisionIds",
  "policyRevisionId",
];

const TARGET_KEYS: readonly string[] = ["id", "expectedVersion"];
const FIELDS_KEYS: readonly string[] = ["code", "name", "dimension", "scaleDigits"];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isIntegerAtLeast(value: unknown, min: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= min;
}

function isDimension(value: unknown): value is Dimension {
  return typeof value === "string" && (DIMENSIONS as readonly string[]).includes(value);
}

function isBusinessDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (Number.isNaN(timestamp)) return false;
  return new Date(timestamp).toISOString().slice(0, 10) === value;
}

function collectUnknownKeys(
  issues: string[],
  path: string,
  value: Record<string, unknown>,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) issues.push(`${path}: 不允许的字段 "${key}"`);
  }
}

export function validateCreateDraftRequest(input: unknown): Result<CreateDraftRequest> {
  if (!isRecord(input)) {
    return fail("INVALID_REQUEST", "请求体必须是 JSON 对象", { issues: ["$: 必须是对象"] });
  }

  const issues: string[] = [];
  collectUnknownKeys(issues, "$", input, TOP_LEVEL_KEYS);

  if (input.schemaVersion !== SCHEMA_VERSION) {
    issues.push(`$.schemaVersion: 必须为 "${SCHEMA_VERSION}"`);
  }

  let idempotencyKey: string | undefined;
  if (isBoundedString(input.idempotencyKey, 1, 128)) {
    idempotencyKey = input.idempotencyKey;
  } else {
    issues.push("$.idempotencyKey: 必须为长度 1..128 的字符串");
  }

  let businessDate: string | undefined;
  if (isBusinessDate(input.businessDate)) {
    businessDate = input.businessDate;
  } else {
    issues.push("$.businessDate: 必须为 YYYY-MM-DD 格式的合法日期");
  }

  let reason: string | undefined;
  if (isBoundedString(input.reason, 1, 2000)) {
    reason = input.reason;
  } else {
    issues.push("$.reason: 必须为长度 1..2000 的字符串");
  }

  let approvalRef: string | undefined;
  if (input.approvalRef !== undefined) {
    if (isUuid(input.approvalRef)) {
      approvalRef = input.approvalRef;
    } else {
      issues.push("$.approvalRef: 必须为 UUID");
    }
  }

  let dependencySnapshotId: string | undefined;
  if (input.dependencySnapshotId !== undefined) {
    if (isUuid(input.dependencySnapshotId)) {
      dependencySnapshotId = input.dependencySnapshotId;
    } else {
      issues.push("$.dependencySnapshotId: 必须为 UUID");
    }
  }

  let target: DraftTarget | undefined;
  let fields: DraftFields | undefined;
  let evidenceIds: string[] | undefined;
  let policyRevisionId: string | undefined;

  const payloadRaw = input.payload;
  if (!isRecord(payloadRaw)) {
    issues.push("$.payload: 必须是对象");
  } else {
    collectUnknownKeys(issues, "$.payload", payloadRaw, PAYLOAD_KEYS);

    const targetRaw = payloadRaw.target;
    if (targetRaw !== undefined) {
      if (!isRecord(targetRaw)) {
        issues.push("$.payload.target: 必须是对象");
      } else {
        collectUnknownKeys(issues, "$.payload.target", targetRaw, TARGET_KEYS);
        const idValue = targetRaw.id;
        const versionValue = targetRaw.expectedVersion;
        const idValid = isUuid(idValue);
        const versionValid = isIntegerAtLeast(versionValue, 1);
        if (!idValid) issues.push("$.payload.target.id: 必须为 UUID");
        if (!versionValid) issues.push("$.payload.target.expectedVersion: 必须为 >= 1 的整数");
        if (idValid && versionValid) {
          target = { id: String(idValue), expectedVersion: Number(versionValue) };
        }
      }
    }

    const fieldsRaw = payloadRaw.fields;
    if (!isRecord(fieldsRaw)) {
      issues.push("$.payload.fields: 必须是对象");
    } else {
      collectUnknownKeys(issues, "$.payload.fields", fieldsRaw, FIELDS_KEYS);
      const codeValue = fieldsRaw.code;
      const nameValue = fieldsRaw.name;
      const dimensionValue = fieldsRaw.dimension;
      const scaleValue = fieldsRaw.scaleDigits;
      const codeValid = isBoundedString(codeValue, 1, 64);
      const nameValid = isBoundedString(nameValue, 1, 200);
      const dimensionValid = isDimension(dimensionValue);
      const scaleValid =
        typeof scaleValue === "number" && Number.isInteger(scaleValue) && scaleValue >= 0 && scaleValue <= 18;
      if (!codeValid) issues.push("$.payload.fields.code: 必须为长度 1..64 的字符串");
      if (!nameValid) issues.push("$.payload.fields.name: 必须为长度 1..200 的字符串");
      if (!dimensionValid) issues.push(`$.payload.fields.dimension: 必须为 ${DIMENSIONS.join("/")} 之一`);
      if (!scaleValid) issues.push("$.payload.fields.scaleDigits: 必须为 0..18 的整数");
      if (codeValid && nameValid && dimensionValid && scaleValid) {
        fields = {
          code: String(codeValue),
          name: String(nameValue),
          dimension: dimensionValue as Dimension,
          scaleDigits: Number(scaleValue),
        };
      }
    }

    const evidenceRaw = payloadRaw.sourceEvidenceRevisionIds;
    if (!Array.isArray(evidenceRaw)) {
      issues.push("$.payload.sourceEvidenceRevisionIds: 必须是数组");
    } else if (evidenceRaw.length < 1 || evidenceRaw.length > 500) {
      issues.push("$.payload.sourceEvidenceRevisionIds: 元素数量必须在 1..500");
    } else {
      const invalidIndexes: number[] = [];
      evidenceRaw.forEach((item, index) => {
        if (!isUuid(item)) invalidIndexes.push(index);
      });
      if (invalidIndexes.length > 0) {
        issues.push(
          `$.payload.sourceEvidenceRevisionIds: 索引 ${invalidIndexes.join(",")} 不是 UUID`,
        );
      } else {
        evidenceIds = evidenceRaw.map((item) => String(item));
      }
    }

    const policyValue = payloadRaw.policyRevisionId;
    if (isUuid(policyValue)) {
      policyRevisionId = policyValue;
    } else {
      issues.push("$.payload.policyRevisionId: 必须为 UUID");
    }
  }

  if (issues.length > 0) {
    return fail("INVALID_REQUEST", "请求体不符合 master.uom.createDraft 请求契约", { issues });
  }

  if (
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    fields === undefined ||
    evidenceIds === undefined ||
    policyRevisionId === undefined
  ) {
    return fail("INVALID_REQUEST", "请求体缺少必填字段", { issues: ["$: 缺少必填字段"] });
  }

  const payload: CreateDraftPayload = {
    ...(target !== undefined ? { target } : {}),
    fields,
    sourceEvidenceRevisionIds: evidenceIds,
    policyRevisionId,
  };

  const request: CreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    ...(approvalRef !== undefined ? { approvalRef } : {}),
    ...(dependencySnapshotId !== undefined ? { dependencySnapshotId } : {}),
    payload,
  };

  return ok(request);
}

/* ------------------------------------------------------------------ repo 层 */

export interface UnitRecord {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly version: number;
}

export interface UomRepository {
  getUnit(id: string): Promise<UnitRecord | undefined>;
  findUnitByCode(code: string): Promise<UnitRecord | undefined>;
}

export interface EvidenceRepository {
  isAccessibleRevision(revisionId: string): Promise<boolean>;
}

export interface PolicyRepository {
  hasRevision(revisionId: string): Promise<boolean>;
}

export interface IdempotencySnapshot {
  readonly requestHash: string;
  readonly response: CreateDraftResponse;
}

export interface IdempotencyStore {
  get(idempotencyKey: string): Promise<IdempotencySnapshot | undefined>;
  save(idempotencyKey: string, snapshot: IdempotencySnapshot): Promise<void>;
}

export class InMemoryUomRepository implements UomRepository {
  private readonly units = new Map<string, UnitRecord>();

  saveUnit(unit: UnitRecord): void {
    this.units.set(unit.id, unit);
  }

  async getUnit(id: string): Promise<UnitRecord | undefined> {
    return this.units.get(id);
  }

  async findUnitByCode(code: string): Promise<UnitRecord | undefined> {
    const normalized = code.trim().toUpperCase();
    for (const unit of this.units.values()) {
      if (unit.code.trim().toUpperCase() === normalized) return unit;
    }
    return undefined;
  }
}

export class InMemoryEvidenceRepository implements EvidenceRepository {
  private readonly revisions = new Set<string>();

  addRevision(revisionId: string): void {
    this.revisions.add(revisionId);
  }

  async isAccessibleRevision(revisionId: string): Promise<boolean> {
    return this.revisions.has(revisionId);
  }
}

export class InMemoryPolicyRepository implements PolicyRepository {
  private readonly revisions = new Set<string>();

  addRevision(revisionId: string): void {
    this.revisions.add(revisionId);
  }

  async hasRevision(revisionId: string): Promise<boolean> {
    return this.revisions.has(revisionId);
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, IdempotencySnapshot>();

  async get(idempotencyKey: string): Promise<IdempotencySnapshot | undefined> {
    return this.records.get(idempotencyKey);
  }

  async save(idempotencyKey: string, snapshot: IdempotencySnapshot): Promise<void> {
    this.records.set(idempotencyKey, snapshot);
  }
}

/* ------------------------------------------------------------------ 幂等哈希 */

function stableStringify(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const parts = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
    return `{${parts.join(",")}}`;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  return JSON.stringify(String(value));
}

export function hashCreateDraftRequest(request: CreateDraftRequest): string {
  return createHash("sha256").update(stableStringify(request), "utf8").digest("hex");
}

/* ------------------------------------------------------------------ service 层 */

export interface MasterUomCreateDraftServiceDeps {
  readonly uomRepository: UomRepository;
  readonly evidenceRepository: EvidenceRepository;
  readonly policyRepository: PolicyRepository;
  readonly idempotencyStore: IdempotencyStore;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export class MasterUomCreateDraftService {
  private readonly deps: MasterUomCreateDraftServiceDeps;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: MasterUomCreateDraftServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async createDraft(request: CreateDraftRequest): Promise<Result<CreateDraftResponse>> {
    const requestHash = hashCreateDraftRequest(request);

    const existing = await this.deps.idempotencyStore.get(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestHash !== requestHash) {
        return fail("IDEMPOTENCY_KEY_CONFLICT", "同一幂等键已被不同的请求体使用", {
          idempotencyKey: request.idempotencyKey,
        });
      }
      return ok({
        status: "completed",
        receipt: { ...existing.response.receipt, replayed: true },
        result: existing.response.result,
      });
    }

    if (!(await this.deps.policyRepository.hasRevision(request.payload.policyRevisionId))) {
      return fail("POLICY_REVISION_NOT_FOUND", "主数据维护政策修订不存在或不可用", {
        policyRevisionId: request.payload.policyRevisionId,
      });
    }

    // 仓储端口异步化后，filter 的同步 predicate 不能 await，改为显式循环：
    // 语义等价（仍逐项检查全部证据、保持原顺序），只是把判定顺序化。
    const inaccessible: string[] = [];
    for (const revisionId of request.payload.sourceEvidenceRevisionIds) {
      if (!(await this.deps.evidenceRepository.isAccessibleRevision(revisionId))) {
        inaccessible.push(revisionId);
      }
    }
    if (inaccessible.length > 0) {
      return fail("EVIDENCE_REVISION_NOT_ACCESSIBLE", "存在不可访问的证据文件修订", {
        revisionIds: inaccessible,
      });
    }

    const target = request.payload.target;
    let changeKind: ChangeKind;
    let draftVersion: number;

    if (target !== undefined) {
      changeKind = "amend";
      const unit = await this.deps.uomRepository.getUnit(target.id);
      if (unit === undefined) {
        return fail("TARGET_NOT_FOUND", "目标计量单位不存在", { targetId: target.id });
      }
      if (unit.version !== target.expectedVersion) {
        return fail("TARGET_VERSION_CONFLICT", "目标对象版本已变化，请重新读取后再提交", {
          targetId: target.id,
          expectedVersion: target.expectedVersion,
          actualVersion: unit.version,
        });
      }
      draftVersion = unit.version + 1;
    } else {
      changeKind = "create";
      const duplicated = await this.deps.uomRepository.findUnitByCode(request.payload.fields.code);
      if (duplicated !== undefined) {
        return fail("UNIT_CODE_DUPLICATED", "计量单位代码已存在", {
          code: duplicated.code,
          unitId: duplicated.id,
        });
      }
      draftVersion = 1;
    }

    const draftId = this.newId();
    const receiptId = this.newId();
    const completedAt = this.now().toISOString();

    const response: CreateDraftResponse = {
      status: "completed",
      receipt: {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: "draft",
        completedAt,
        replayed: false,
        affectedObjects: [
          { objectType: DRAFT_OBJECT_TYPE, objectId: draftId, version: draftVersion },
        ],
      },
      result: { draftId, draftVersion, changeKind },
    };

    await this.deps.idempotencyStore.save(request.idempotencyKey, { requestHash, response });
    return ok(response);
  }
}

/* ------------------------------------------------------------------ handler 层 */

export const STATUS_BY_CODE: Record<CommandErrorCode, number> = {
  INVALID_REQUEST: 400,
  IDEMPOTENCY_KEY_CONFLICT: 409,
  POLICY_REVISION_NOT_FOUND: 404,
  EVIDENCE_REVISION_NOT_ACCESSIBLE: 403,
  TARGET_NOT_FOUND: 404,
  TARGET_VERSION_CONFLICT: 409,
  UNIT_CODE_DUPLICATED: 409,
};

export interface CommandErrorBody {
  readonly error: CommandError;
}

export type CreateDraftHandlerOutcome =
  | { readonly ok: true; readonly status: 200; readonly body: CreateDraftResponse }
  | { readonly ok: false; readonly status: number; readonly body: CommandErrorBody };

export class MasterUomCreateDraftHandler {
  private readonly service: MasterUomCreateDraftService;

  constructor(service: MasterUomCreateDraftService) {
    this.service = service;
  }

  async handle(input: unknown): Promise<CreateDraftHandlerOutcome> {
    const validated = validateCreateDraftRequest(input);
    if (!validated.ok) {
      return { ok: false, status: 400, body: { error: validated.error } };
    }

    const result = await this.service.createDraft(validated.value);
    if (!result.ok) {
      return {
        ok: false,
        status: STATUS_BY_CODE[result.error.code],
        body: { error: result.error },
      };
    }

    return { ok: true, status: 200, body: result.value };
  }
}

export function createMasterUomCreateDraftHandler(
  deps: MasterUomCreateDraftServiceDeps,
): MasterUomCreateDraftHandler {
  return new MasterUomCreateDraftHandler(new MasterUomCreateDraftService(deps));
}
