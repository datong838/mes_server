/**
 * rule.engineeringSpec.createDraft —— 工程规格草案创建命令。
 *
 * 分层说明：
 *  - handler：入参校验（冻结的 request schema）+ 编排（幂等判定 → CAS → 落库 → 组装回执）；
 *  - service：领域逻辑内联在 handler 中（version = expectedVersion + 1 的 CAS 递增、幂等回放）；
 *  - repo：DraftRepo 抽象 + InMemoryDraftRepo 实现，可整体替换为真实存储。
 */
import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.engineeringSpec.createDraft' as const;
export const REQUEST_SCHEMA_VERSION = 'u21-native-engineering-customer-authoring.1' as const;
export const CUSTOMER_CONFIRMATION_POLICY_SCHEMA_VERSION = 'customer-confirmation-policy.1' as const;
export const PARAMETER_FAMILY = 'engineeringSpec' as const;
export const RESULT_KIND = 'native_rule_authored' as const;

/** 正 BIGINT 上界 9223372036854775807。 */
export const BIGINT_MAX = 9223372036854775807n;

export const BUILTIN_FIELD_CODES = [
  'alloyGrade',
  'temper',
  'surfaceCode',
  'colorCode',
  'lengthMm',
  'lengthToleranceMm',
  'linearMassKgM',
  'pieceMassKg',
  'coatingUm',
  'hardnessRequirement',
  'piecesPerPack',
] as const;

export type BuiltinFieldCode = (typeof BUILTIN_FIELD_CODES)[number];

const BUILTIN_FIELD_CODE_SET = new Set<string>(BUILTIN_FIELD_CODES);

/* ============================ 契约类型 ============================ */

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'RANGE_OVERFLOW';

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface RevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: 'business_rule_revision' | 'rule_revision_control';
  objectId: string;
  revisionRef: RevisionRef;
}

export interface Receipt {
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
  status: 'completed';
  receipt: Receipt;
  result: CreateDraftResult;
}

export type HandlerResult =
  | { ok: true; value: CreateDraftResponse }
  | { ok: false; error: { code: ErrorCode; message: string; details?: ValidationIssue[] } };

/* ============================ 已解析入参 ============================ */

export interface ParsedDefinition {
  id: string;
  expectedVersion: string;
}

export interface ParsedParameters {
  requiredBuiltinFieldCodes?: BuiltinFieldCode[];
  requiredDefinitionRevisionIds?: string[];
  optionalDefinitionRevisionIds?: string[];
  requireDrawing?: boolean;
  requireCustomerConfirmation?: boolean;
  customerConfirmationPolicy?: Record<string, unknown>;
}

export interface ParsedPayload {
  parameterFamily: typeof PARAMETER_FAMILY;
  definition: ParsedDefinition;
  profileAdoptionId?: string;
  engineManifestRevisionId?: string;
  parameters?: ParsedParameters;
}

export interface ParsedRequest {
  schemaVersion: typeof REQUEST_SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate?: string;
  reason?: string;
  payload: ParsedPayload;
}

/* ============================ 基础校验工具 ============================ */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_BIGINT_PATTERN = /^[1-9][0-9]*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/** 正 BIGINT 十进制字符串：1..9223372036854775807，禁止前导零与 JS number。 */
export function isPositiveBigintString(value: string): boolean {
  if (!POSITIVE_BIGINT_PATTERN.test(value)) return false;
  if (value.length > 19) return false;
  return BigInt(value) <= BIGINT_MAX;
}

export function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 10) === value;
}

function collectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  basePath: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (allowed.has(key)) continue;
    issues.push({
      path: basePath === '' ? key : `${basePath}.${key}`,
      message: 'is not allowed (additionalProperties: false)',
    });
  }
}

function readBuiltinFieldCodes(
  raw: unknown,
  path: string,
  issues: ValidationIssue[],
): BuiltinFieldCode[] | null {
  if (!Array.isArray(raw)) {
    issues.push({ path, message: 'must be an array' });
    return null;
  }
  if (raw.length > 11) {
    issues.push({ path, message: 'must contain at most 11 items' });
  }
  const seen = new Set<string>();
  const result: BuiltinFieldCode[] = [];
  raw.forEach((item, index) => {
    if (typeof item !== 'string' || !BUILTIN_FIELD_CODE_SET.has(item)) {
      issues.push({
        path: `${path}[${index}]`,
        message: `must be one of ${BUILTIN_FIELD_CODES.join(' | ')}`,
      });
      return;
    }
    if (seen.has(item)) {
      issues.push({ path: `${path}[${index}]`, message: 'must be unique' });
      return;
    }
    seen.add(item);
    result.push(item as BuiltinFieldCode);
  });
  return result;
}

function readUuidArray(raw: unknown, path: string, issues: ValidationIssue[]): string[] | null {
  if (!Array.isArray(raw)) {
    issues.push({ path, message: 'must be an array' });
    return null;
  }
  if (raw.length > 500) {
    issues.push({ path, message: 'must contain at most 500 items' });
  }
  const seen = new Set<string>();
  const result: string[] = [];
  raw.forEach((item, index) => {
    if (typeof item !== 'string' || !isUuid(item)) {
      issues.push({ path: `${path}[${index}]`, message: 'must be a uuid' });
      return;
    }
    if (seen.has(item)) {
      issues.push({ path: `${path}[${index}]`, message: 'must be unique' });
      return;
    }
    seen.add(item);
    result.push(item);
  });
  return result;
}

function readOptionalUuid(
  raw: unknown,
  path: string,
  issues: ValidationIssue[],
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !isUuid(raw)) {
    issues.push({ path, message: 'must be a uuid' });
    return undefined;
  }
  return raw;
}

/* ============================ 入参校验（冻结 schema） ============================ */

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'payload',
]);

const PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'parameterFamily',
  'definition',
  'profileAdoptionId',
  'engineManifestRevisionId',
  'parameters',
]);

const DEFINITION_KEYS: ReadonlySet<string> = new Set(['id', 'expectedVersion']);

function validateDefinition(raw: unknown, issues: ValidationIssue[]): ParsedDefinition | null {
  if (!isPlainObject(raw)) {
    issues.push({ path: 'payload.definition', message: 'must be an object' });
    return null;
  }
  collectUnknownKeys(raw, DEFINITION_KEYS, 'payload.definition', issues);

  let id: string | null = null;
  if (typeof raw.id !== 'string' || !isUuid(raw.id)) {
    issues.push({ path: 'payload.definition.id', message: 'must be a uuid' });
  } else {
    id = raw.id;
  }

  let expectedVersion: string | null = null;
  if (typeof raw.expectedVersion !== 'string' || !isPositiveBigintString(raw.expectedVersion)) {
    issues.push({
      path: 'payload.definition.expectedVersion',
      message: 'must be a positive BIGINT decimal string (1 .. 9223372036854775807)',
    });
  } else {
    expectedVersion = raw.expectedVersion;
  }

  if (id === null || expectedVersion === null) return null;
  return { id, expectedVersion };
}

function validateParameters(raw: unknown, issues: ValidationIssue[]): ParsedParameters | null {
  if (!isPlainObject(raw)) {
    issues.push({ path: 'payload.parameters', message: 'must be an object' });
    return null;
  }
  // 冻结契约中 parameters 的属性清单在任务摘要里被截断，此处只强校验已冻结的已知属性。
  const out: ParsedParameters = {};

  if (raw.requiredBuiltinFieldCodes !== undefined) {
    const codes = readBuiltinFieldCodes(
      raw.requiredBuiltinFieldCodes,
      'payload.parameters.requiredBuiltinFieldCodes',
      issues,
    );
    if (codes !== null) out.requiredBuiltinFieldCodes = codes;
  }

  if (raw.requiredDefinitionRevisionIds !== undefined) {
    const ids = readUuidArray(
      raw.requiredDefinitionRevisionIds,
      'payload.parameters.requiredDefinitionRevisionIds',
      issues,
    );
    if (ids !== null) out.requiredDefinitionRevisionIds = ids;
  }

  if (raw.optionalDefinitionRevisionIds !== undefined) {
    const ids = readUuidArray(
      raw.optionalDefinitionRevisionIds,
      'payload.parameters.optionalDefinitionRevisionIds',
      issues,
    );
    if (ids !== null) out.optionalDefinitionRevisionIds = ids;
  }

  if (raw.requireDrawing !== undefined) {
    if (typeof raw.requireDrawing !== 'boolean') {
      issues.push({ path: 'payload.parameters.requireDrawing', message: 'must be a boolean' });
    } else {
      out.requireDrawing = raw.requireDrawing;
    }
  }

  if (raw.requireCustomerConfirmation !== undefined) {
    if (typeof raw.requireCustomerConfirmation !== 'boolean') {
      issues.push({
        path: 'payload.parameters.requireCustomerConfirmation',
        message: 'must be a boolean',
      });
    } else {
      out.requireCustomerConfirmation = raw.requireCustomerConfirmation;
    }
  }

  if (raw.customerConfirmationPolicy !== undefined) {
    if (!isPlainObject(raw.customerConfirmationPolicy)) {
      issues.push({
        path: 'payload.parameters.customerConfirmationPolicy',
        message: 'must be an object',
      });
    } else if (
      raw.customerConfirmationPolicy.schemaVersion !== CUSTOMER_CONFIRMATION_POLICY_SCHEMA_VERSION
    ) {
      issues.push({
        path: 'payload.parameters.customerConfirmationPolicy.schemaVersion',
        message: `must equal "${CUSTOMER_CONFIRMATION_POLICY_SCHEMA_VERSION}"`,
      });
    } else {
      out.customerConfirmationPolicy = raw.customerConfirmationPolicy;
    }
  }

  return out;
}

function validatePayload(raw: unknown, issues: ValidationIssue[]): ParsedPayload | null {
  if (!isPlainObject(raw)) {
    issues.push({ path: 'payload', message: 'must be an object' });
    return null;
  }
  collectUnknownKeys(raw, PAYLOAD_KEYS, 'payload', issues);

  if (raw.parameterFamily !== PARAMETER_FAMILY) {
    issues.push({
      path: 'payload.parameterFamily',
      message: `must equal "${PARAMETER_FAMILY}"`,
    });
  }

  const definition = validateDefinition(raw.definition, issues);
  const profileAdoptionId = readOptionalUuid(
    raw.profileAdoptionId,
    'payload.profileAdoptionId',
    issues,
  );
  const engineManifestRevisionId = readOptionalUuid(
    raw.engineManifestRevisionId,
    'payload.engineManifestRevisionId',
    issues,
  );

  let parameters: ParsedParameters | undefined;
  if (raw.parameters !== undefined) {
    const parsed = validateParameters(raw.parameters, issues);
    if (parsed !== null) parameters = parsed;
  }

  if (definition === null) return null;

  const payload: ParsedPayload = { parameterFamily: PARAMETER_FAMILY, definition };
  if (profileAdoptionId !== undefined) payload.profileAdoptionId = profileAdoptionId;
  if (engineManifestRevisionId !== undefined) {
    payload.engineManifestRevisionId = engineManifestRevisionId;
  }
  if (parameters !== undefined) payload.parameters = parameters;
  return payload;
}

type ValidationResult =
  | { ok: true; value: ParsedRequest }
  | { ok: false; issues: ValidationIssue[] };

export function validateCreateDraftRequest(raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'request body must be a JSON object' }] };
  }

  const issues: ValidationIssue[] = [];
  collectUnknownKeys(raw, TOP_LEVEL_KEYS, '', issues);

  if (raw.schemaVersion !== REQUEST_SCHEMA_VERSION) {
    issues.push({
      path: 'schemaVersion',
      message: `must equal "${REQUEST_SCHEMA_VERSION}"`,
    });
  }

  let idempotencyKey: string | null = null;
  if (
    typeof raw.idempotencyKey !== 'string' ||
    raw.idempotencyKey.length < 1 ||
    raw.idempotencyKey.length > 128
  ) {
    issues.push({ path: 'idempotencyKey', message: 'must be a string of 1..128 characters' });
  } else {
    idempotencyKey = raw.idempotencyKey;
  }

  let businessDate: string | undefined;
  if (raw.businessDate !== undefined) {
    if (typeof raw.businessDate !== 'string' || !isCalendarDate(raw.businessDate)) {
      issues.push({ path: 'businessDate', message: 'must be a valid date (YYYY-MM-DD)' });
    } else {
      businessDate = raw.businessDate;
    }
  }

  let reason: string | undefined;
  if (raw.reason !== undefined) {
    if (typeof raw.reason !== 'string' || raw.reason.length < 1 || raw.reason.length > 2000) {
      issues.push({ path: 'reason', message: 'must be a string of 1..2000 characters' });
    } else {
      reason = raw.reason;
    }
  }

  const payload = validatePayload(raw.payload, issues);

  if (issues.length > 0 || idempotencyKey === null || payload === null) {
    return { ok: false, issues };
  }

  const value: ParsedRequest = {
    schemaVersion: REQUEST_SCHEMA_VERSION,
    idempotencyKey,
    payload,
  };
  if (businessDate !== undefined) value.businessDate = businessDate;
  if (reason !== undefined) value.reason = reason;
  return { ok: true, value };
}

/* ============================ 通用小工具 ============================ */

/** 稳定序列化：键排序，用于幂等指纹比对。 */
function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** 契约要求 completedAt 为微秒精度 UTC：YYYY-MM-DDTHH:mm:ss.ffffffZ。 */
export function formatCompletedAt(now: Date): string {
  const iso = now.toISOString();
  const head = iso.slice(0, 19);
  const micros = `${String(now.getUTCMilliseconds()).padStart(3, '0')}000`;
  return `${head}.${micros}Z`;
}

/* ============================ repo ============================ */

export interface RevisionState {
  ruleRevisionId: string;
  ruleVersion: bigint;
  controlId: string;
  controlVersion: bigint;
}

export interface IdempotencyRecord {
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface DraftRepo {
  getRevision(definitionId: string): RevisionState | undefined;
  saveRevision(definitionId: string, state: RevisionState): void;
  getIdempotency(key: string): IdempotencyRecord | undefined;
  saveIdempotency(key: string, record: IdempotencyRecord): void;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly revisions = new Map<string, RevisionState>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  getRevision(definitionId: string): RevisionState | undefined {
    return this.revisions.get(definitionId);
  }

  saveRevision(definitionId: string, state: RevisionState): void {
    this.revisions.set(definitionId, state);
  }

  getIdempotency(key: string): IdempotencyRecord | undefined {
    return this.idempotency.get(key);
  }

  saveIdempotency(key: string, record: IdempotencyRecord): void {
    this.idempotency.set(key, record);
  }

  clear(): void {
    this.revisions.clear();
    this.idempotency.clear();
  }
}

/* ============================ handler / service ============================ */

export interface CreateDraftHandlerDeps {
  repo?: DraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export interface CreateDraftHandler {
  handle(request: unknown): Promise<HandlerResult>;
  readonly repo: DraftRepo;
}

function markReplayed(response: CreateDraftResponse): CreateDraftResponse {
  const [revisionObject, controlObject] = response.receipt.affectedObjects;
  return {
    status: 'completed',
    receipt: {
      receiptId: response.receipt.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: response.receipt.idempotencyKey,
      completedAt: response.receipt.completedAt,
      resultKind: RESULT_KIND,
      replayed: true,
      affectedObjects: [
        {
          objectType: revisionObject.objectType,
          objectId: revisionObject.objectId,
          revisionRef: {
            kind: 'cas',
            committedVersion: revisionObject.revisionRef.committedVersion,
          },
        },
        {
          objectType: controlObject.objectType,
          objectId: controlObject.objectId,
          revisionRef: {
            kind: 'cas',
            committedVersion: controlObject.revisionRef.committedVersion,
          },
        },
      ],
    },
    result: {
      ruleRevisionId: response.result.ruleRevisionId,
      ruleVersion: response.result.ruleVersion,
    },
  };
}

export function createCreateDraftHandler(deps: CreateDraftHandlerDeps = {}): CreateDraftHandler {
  const repo = deps.repo ?? new InMemoryDraftRepo();
  const now = deps.now ?? ((): Date => new Date());
  const newId = deps.newId ?? ((): string => randomUUID());

  async function handle(rawRequest: unknown): Promise<HandlerResult> {
    // 1) 入参校验
    const validated = validateCreateDraftRequest(rawRequest);
    if (!validated.ok) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'request validation failed',
          details: validated.issues,
        },
      };
    }

    const request = validated.value;
    const fingerprint = canonicalize(request);

    // 2) 幂等判定
    const existing = repo.getIdempotency(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: `idempotencyKey "${request.idempotencyKey}" was already used with a different payload`,
            details: [{ path: 'idempotencyKey', message: 'reused with a different request body' }],
          },
        };
      }
      return { ok: true, value: markReplayed(existing.response) };
    }

    // 3) CAS 版本校验
    const definition = request.payload.definition;
    const expectedVersion = BigInt(definition.expectedVersion);
    const current = repo.getRevision(definition.id);

    if (current !== undefined && current.ruleVersion !== expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `expectedVersion ${expectedVersion.toString()} does not match current ruleVersion ${current.ruleVersion.toString()}`,
          details: [
            {
              path: 'payload.definition.expectedVersion',
              message: 'optimistic lock failed; reload the rule and retry',
            },
          ],
        },
      };
    }

    const committedVersion = expectedVersion + 1n;
    if (committedVersion > BIGINT_MAX) {
      return {
        ok: false,
        error: {
          code: 'RANGE_OVERFLOW',
          message: 'rule version would exceed BIGINT range (9223372036854775807)',
          details: [{ path: 'payload.definition.expectedVersion', message: 'version overflow' }],
        },
      };
    }

    const ruleRevisionId = current?.ruleRevisionId ?? definition.id;
    const controlId = current?.controlId ?? newId();
    const controlVersion = (current?.controlVersion ?? 0n) + 1n;

    repo.saveRevision(definition.id, {
      ruleRevisionId,
      ruleVersion: committedVersion,
      controlId,
      controlVersion,
    });

    // 4) 组装回执
    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId: newId(),
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        completedAt: formatCompletedAt(now()),
        resultKind: RESULT_KIND,
        replayed: false,
        affectedObjects: [
          {
            objectType: 'business_rule_revision',
            objectId: ruleRevisionId,
            revisionRef: { kind: 'cas', committedVersion: committedVersion.toString() },
          },
          {
            objectType: 'rule_revision_control',
            objectId: controlId,
            revisionRef: { kind: 'cas', committedVersion: controlVersion.toString() },
          },
        ],
      },
      result: {
        ruleRevisionId,
        ruleVersion: committedVersion.toString(),
      },
    };

    repo.saveIdempotency(request.idempotencyKey, { fingerprint, response });
    return { ok: true, value: response };
  }

  return { handle, repo };
}

const defaultHandler = createCreateDraftHandler();

export const handleCreateDraft = (request: unknown): Promise<HandlerResult> =>
  defaultHandler.handle(request);

export default defaultHandler;
