/**
 * rule.energyMeter.createDraft
 *
 * 命令式（command）处理器：创建一张能源计量规则（energyMeter 参数族）的草稿修订。
 * 分层：handler（入参校验 + 编排） / service（业务守卫 + CAS） / repo（内存实现，可替换）。
 * 契约以 cloud/contracts/schemas/rule.energyMeter.createDraft.{request,response}.schema.json 为准（只读）。
 */
import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.energyMeter.createDraft' as const;
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;

const BIGINT_MAX = 9223372036854775807n;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** numeric(20,6) 十进制字符串：最多 14 位整数 + 最多 6 位小数 */
const DECIMAL_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const BIGINT_DECIMAL_RE = /^[1-9][0-9]{0,18}$/;

export type CommandErrorCode =
  | 'VALIDATION_ERROR'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'RULE_REVISION_NOT_FOUND'
  | 'RULE_CONTROL_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'DOMAIN_GUARD_VIOLATION'
  | 'INTERNAL_ERROR';

export type ParameterFamily = 'energyMeter';
export type MissingReading = 'reject' | 'approved_estimate';
export type ReplacementBoundary = 'independent_segments';
export type AllocationBasis = 'metered' | 'machine_hours' | 'approved_quantity';

/** 带乐观锁版本号的对象引用 */
export interface VersionedRef {
  id: string;
  expectedVersion: number;
}

/** payload.definition：被编辑的业务规则修订（actual BIGINT 以十进制字符串表达） */
export interface RuleDefinitionRef {
  id: string;
  expectedVersion: string;
}

export interface EnergyMeterParameters {
  multiplier: string;
  rolloverMaximum: string;
  readingUom: VersionedRef;
  missingReading: MissingReading;
  replacementBoundary: ReplacementBoundary;
  allocationBasis: AllocationBasis;
  allocationPolicyRevision: VersionedRef;
}

export interface CreateDraftPayload {
  parameterFamily: ParameterFamily;
  definition: RuleDefinitionRef;
  profileAdoptionId?: string;
  engineManifestRevisionId?: string;
  parameters: EnergyMeterParameters;
}

export interface CreateDraftCommand {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: CreateDraftPayload;
}

export interface AffectedObjectRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: 'business_rule_revision' | 'rule_revision_control';
  objectId: string;
  revisionRef: AffectedObjectRef;
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: 'native_rule_authored';
  replayed: boolean;
  affectedObjects: [AffectedObject, AffectedObject];
}

export interface CreateDraftResult {
  ruleRevisionId: string;
  ruleVersion: string;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
  result: CreateDraftResult;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface CreateDraftErrorBody {
  error: {
    code: CommandErrorCode;
    message: string;
    details: ValidationIssue[];
  };
}

export type CreateDraftOutcome =
  | { ok: true; status: 200; body: CreateDraftResponse }
  | { ok: false; status: 400 | 404 | 409 | 422 | 500; body: CreateDraftErrorBody };

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface BusinessRuleRevisionRecord {
  id: string;
  controlId: string;
  version: string;
  businessDate: string;
  reason: string;
  parameters: EnergyMeterParameters;
  lastIdempotencyKey: string;
}

export interface RuleRevisionControlRecord {
  id: string;
  parameterFamily: string;
  committedVersion: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestHash: string;
  response: CreateDraftResponse;
  createdAt: string;
}

export interface EnergyMeterRuleRepo {
  getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  putIdempotencyRecord(record: IdempotencyRecord): Promise<void>;
  getControl(parameterFamily: string): Promise<RuleRevisionControlRecord | undefined>;
  putControl(record: RuleRevisionControlRecord): Promise<void>;
  getRevision(id: string): Promise<BusinessRuleRevisionRecord | undefined>;
  putRevision(record: BusinessRuleRevisionRecord): Promise<void>;
}

export interface InMemorySeed {
  controls?: RuleRevisionControlRecord[];
  revisions?: BusinessRuleRevisionRecord[];
}

/** 内存 repo：测试/本地运行使用，可被真实数据访问实现替换 */
export class InMemoryEnergyMeterRuleRepo implements EnergyMeterRuleRepo {
  private readonly idempotencyRecords = new Map<string, IdempotencyRecord>();
  private readonly controlByFamily = new Map<string, RuleRevisionControlRecord>();
  private readonly revisions = new Map<string, BusinessRuleRevisionRecord>();

  constructor(seed: InMemorySeed = {}) {
    for (const control of seed.controls ?? []) {
      this.controlByFamily.set(control.parameterFamily, { ...control });
    }
    for (const revision of seed.revisions ?? []) {
      this.revisions.set(revision.id, { ...revision });
    }
  }

  async getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    return this.idempotencyRecords.get(idempotencyKey);
  }

  async putIdempotencyRecord(record: IdempotencyRecord): Promise<void> {
    this.idempotencyRecords.set(record.idempotencyKey, record);
  }

  async getControl(parameterFamily: string): Promise<RuleRevisionControlRecord | undefined> {
    return this.controlByFamily.get(parameterFamily);
  }

  async putControl(record: RuleRevisionControlRecord): Promise<void> {
    this.controlByFamily.set(record.parameterFamily, record);
  }

  async getRevision(id: string): Promise<BusinessRuleRevisionRecord | undefined> {
    return this.revisions.get(id);
  }

  async putRevision(record: BusinessRuleRevisionRecord): Promise<void> {
    this.revisions.set(record.id, record);
  }
}

/* ------------------------------------------------------------------ */
/* 校验工具                                                            */
/* ------------------------------------------------------------------ */

interface ParseSuccess {
  ok: true;
  command: CreateDraftCommand;
}

interface ParseFailure {
  ok: false;
  issues: ValidationIssue[];
}

export type ParseResult = ParseSuccess | ParseFailure;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      issues.push({ path: `${path}.${key}`, message: 'is not an allowed property' });
    }
  }
}

function isCalendarDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1] ?? '');
  const month = Number(match[2] ?? '');
  const day = Number(match[3] ?? '');
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day;
}

function isPositiveBigintDecimal(value: string): boolean {
  if (!BIGINT_DECIMAL_RE.test(value)) {
    return false;
  }
  try {
    return BigInt(value) <= BIGINT_MAX;
  } catch {
    return false;
  }
}

function isStrictlyPositiveDecimal(value: string): boolean {
  if (!DECIMAL_RE.test(value)) {
    return false;
  }
  return /[1-9]/.test(value);
}

const ROOT_KEYS: ReadonlySet<string> = new Set([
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
const REF_KEYS: ReadonlySet<string> = new Set(['id', 'expectedVersion']);
const PARAMETERS_KEYS: ReadonlySet<string> = new Set([
  'multiplier',
  'rolloverMaximum',
  'readingUom',
  'missingReading',
  'replacementBoundary',
  'allocationBasis',
  'allocationPolicyRevision',
]);

function parseVersionedRef(raw: unknown, path: string, issues: ValidationIssue[]): VersionedRef | null {
  if (!isRecord(raw)) {
    issues.push({ path, message: 'must be an object' });
    return null;
  }
  rejectUnknownKeys(raw, REF_KEYS, path, issues);

  const idRaw = raw['id'];
  const id = typeof idRaw === 'string' && UUID_RE.test(idRaw) ? idRaw : null;
  if (id === null) {
    issues.push({ path: `${path}.id`, message: 'must be a uuid' });
  }

  const versionRaw = raw['expectedVersion'];
  const expectedVersion =
    typeof versionRaw === 'number' && Number.isInteger(versionRaw) && versionRaw >= 1 ? versionRaw : null;
  if (expectedVersion === null) {
    issues.push({ path: `${path}.expectedVersion`, message: 'must be an integer >= 1' });
  }

  if (id === null || expectedVersion === null) {
    return null;
  }
  return { id, expectedVersion };
}

function parseDefinitionRef(raw: unknown, path: string, issues: ValidationIssue[]): RuleDefinitionRef | null {
  if (!isRecord(raw)) {
    issues.push({ path, message: 'must be an object' });
    return null;
  }
  rejectUnknownKeys(raw, DEFINITION_KEYS, path, issues);

  const idRaw = raw['id'];
  const id = typeof idRaw === 'string' && UUID_RE.test(idRaw) ? idRaw : null;
  if (id === null) {
    issues.push({ path: `${path}.id`, message: 'must be a uuid' });
  }

  const versionRaw = raw['expectedVersion'];
  const expectedVersion =
    typeof versionRaw === 'string' && isPositiveBigintDecimal(versionRaw) ? versionRaw : null;
  if (expectedVersion === null) {
    issues.push({
      path: `${path}.expectedVersion`,
      message: 'must be a positive BIGINT decimal string (<= 9223372036854775807), not a JS number',
    });
  }

  if (id === null || expectedVersion === null) {
    return null;
  }
  return { id, expectedVersion };
}

function parseParameters(raw: unknown, path: string, issues: ValidationIssue[]): EnergyMeterParameters | null {
  if (!isRecord(raw)) {
    issues.push({ path, message: 'must be an object' });
    return null;
  }
  rejectUnknownKeys(raw, PARAMETERS_KEYS, path, issues);

  const multiplierRaw = raw['multiplier'];
  const multiplier = typeof multiplierRaw === 'string' && DECIMAL_RE.test(multiplierRaw) ? multiplierRaw : null;
  if (multiplier === null) {
    issues.push({ path: `${path}.multiplier`, message: 'must be a decimal string matching numeric(20,6)' });
  }

  const rolloverRaw = raw['rolloverMaximum'];
  const rolloverMaximum = typeof rolloverRaw === 'string' && DECIMAL_RE.test(rolloverRaw) ? rolloverRaw : null;
  if (rolloverMaximum === null) {
    issues.push({ path: `${path}.rolloverMaximum`, message: 'must be a non-negative decimal string matching numeric(20,6)' });
  }

  const readingUom = parseVersionedRef(raw['readingUom'], `${path}.readingUom`, issues);
  const allocationPolicyRevision = parseVersionedRef(
    raw['allocationPolicyRevision'],
    `${path}.allocationPolicyRevision`,
    issues,
  );

  const missingReadingRaw = raw['missingReading'];
  const missingReading =
    missingReadingRaw === 'reject' || missingReadingRaw === 'approved_estimate' ? missingReadingRaw : null;
  if (missingReading === null) {
    issues.push({ path: `${path}.missingReading`, message: 'must be "reject" or "approved_estimate"' });
  }

  const replacementBoundaryRaw = raw['replacementBoundary'];
  const replacementBoundary = replacementBoundaryRaw === 'independent_segments' ? 'independent_segments' : null;
  if (replacementBoundary === null) {
    issues.push({ path: `${path}.replacementBoundary`, message: 'must be "independent_segments"' });
  }

  const allocationBasisRaw = raw['allocationBasis'];
  const allocationBasis =
    allocationBasisRaw === 'metered' ||
    allocationBasisRaw === 'machine_hours' ||
    allocationBasisRaw === 'approved_quantity'
      ? allocationBasisRaw
      : null;
  if (allocationBasis === null) {
    issues.push({
      path: `${path}.allocationBasis`,
      message: 'must be one of "metered" | "machine_hours" | "approved_quantity"',
    });
  }

  if (
    multiplier === null ||
    rolloverMaximum === null ||
    readingUom === null ||
    missingReading === null ||
    replacementBoundary === null ||
    allocationBasis === null ||
    allocationPolicyRevision === null
  ) {
    return null;
  }

  return {
    multiplier,
    rolloverMaximum,
    readingUom,
    missingReading,
    replacementBoundary,
    allocationBasis,
    allocationPolicyRevision,
  };
}

function optionalUuid(raw: unknown, path: string, issues: ValidationIssue[]): string | null {
  if (raw === undefined) {
    return null;
  }
  if (typeof raw !== 'string' || !UUID_RE.test(raw)) {
    issues.push({ path, message: 'must be a uuid' });
    return null;
  }
  return raw;
}

function parsePayload(raw: unknown, issues: ValidationIssue[]): CreateDraftPayload | null {
  if (!isRecord(raw)) {
    issues.push({ path: '$.payload', message: 'must be an object' });
    return null;
  }
  rejectUnknownKeys(raw, PAYLOAD_KEYS, '$.payload', issues);

  const familyRaw = raw['parameterFamily'];
  const parameterFamily: ParameterFamily | null = familyRaw === 'energyMeter' ? 'energyMeter' : null;
  if (parameterFamily === null) {
    issues.push({ path: '$.payload.parameterFamily', message: 'must equal "energyMeter"' });
  }

  const definition = parseDefinitionRef(raw['definition'], '$.payload.definition', issues);
  const parameters = parseParameters(raw['parameters'], '$.payload.parameters', issues);
  const profileAdoptionId = optionalUuid(raw['profileAdoptionId'], '$.payload.profileAdoptionId', issues);
  const engineManifestRevisionId = optionalUuid(
    raw['engineManifestRevisionId'],
    '$.payload.engineManifestRevisionId',
    issues,
  );

  if (parameterFamily === null || definition === null || parameters === null) {
    return null;
  }

  const payload: CreateDraftPayload = { parameterFamily, definition, parameters };
  if (profileAdoptionId !== null) {
    payload.profileAdoptionId = profileAdoptionId;
  }
  if (engineManifestRevisionId !== null) {
    payload.engineManifestRevisionId = engineManifestRevisionId;
  }
  return payload;
}

/** 校验并归一化入参（未知字段一律拒绝，符合 additionalProperties: false） */
export function parseCreateDraftCommand(input: unknown): ParseResult {
  if (!isRecord(input)) {
    return { ok: false, issues: [{ path: '$', message: 'must be a JSON object' }] };
  }

  const issues: ValidationIssue[] = [];
  rejectUnknownKeys(input, ROOT_KEYS, '$', issues);

  const schemaVersionRaw = input['schemaVersion'];
  if (schemaVersionRaw !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must equal "${SCHEMA_VERSION}"` });
  }

  const idempotencyKeyRaw = input['idempotencyKey'];
  const idempotencyKey = typeof idempotencyKeyRaw === 'string' ? idempotencyKeyRaw : null;
  if (idempotencyKey === null || idempotencyKey.length < 1 || idempotencyKey.length > 128) {
    issues.push({ path: '$.idempotencyKey', message: 'must be a string of length 1..128' });
  }

  const businessDateRaw = input['businessDate'];
  const businessDate =
    typeof businessDateRaw === 'string' && isCalendarDate(businessDateRaw) ? businessDateRaw : null;
  if (businessDate === null) {
    issues.push({ path: '$.businessDate', message: 'must be a calendar date in YYYY-MM-DD form' });
  }

  const reasonRaw = input['reason'];
  const reason = typeof reasonRaw === 'string' ? reasonRaw : null;
  if (reason === null || reason.length < 1 || reason.length > 2000) {
    issues.push({ path: '$.reason', message: 'must be a string of length 1..2000' });
  }

  const payload = parsePayload(input['payload'], issues);

  if (
    idempotencyKey === null ||
    businessDate === null ||
    reason === null ||
    payload === null ||
    issues.length > 0
  ) {
    if (issues.length === 0) {
      issues.push({ path: '$', message: 'request could not be parsed' });
    }
    return { ok: false, issues };
  }

  return {
    ok: true,
    command: { schemaVersion: SCHEMA_VERSION, idempotencyKey, businessDate, reason, payload },
  };
}

/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === undefined) {
    return 'null';
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

/** 固定 6 位小数、UTC、Z 结尾（response schema 的 completedAt 要求） */
export function formatTimestamp(date: Date): string {
  const iso = date.toISOString();
  const base = iso.slice(0, 19);
  const millis = iso.slice(20, 23);
  return `${base}.${millis.padEnd(6, '0')}Z`;
}

function failure(
  status: 400 | 404 | 409 | 422 | 500,
  code: CommandErrorCode,
  message: string,
  details: ValidationIssue[],
): CreateDraftOutcome {
  return { ok: false, status, body: { error: { code, message, details } } };
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

export interface CreateDraftDeps {
  repo: EnergyMeterRuleRepo;
  now?: () => Date;
  newId?: () => string;
}

/**
 * rule.energyMeter.createDraft
 *
 * 幂等语义：同一 idempotencyKey + 同一请求体 → 回放已存 receipt（replayed=true）；
 * 同一 idempotencyKey + 不同请求体 → 409 IDEMPOTENCY_KEY_REUSED。
 */
export async function createDraftEnergyMeterRule(
  input: unknown,
  deps: CreateDraftDeps,
): Promise<CreateDraftOutcome> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  const parsed = parseCreateDraftCommand(input);
  if (!parsed.ok) {
    return failure(400, 'VALIDATION_ERROR', 'request failed schema validation', parsed.issues);
  }
  const command = parsed.command;
  const requestHash = stableStringify(command);

  try {
    const stored = await deps.repo.getIdempotencyRecord(command.idempotencyKey);
    if (stored !== undefined) {
      if (stored.requestHash !== requestHash) {
        return failure(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          'idempotencyKey has already been used with a different request payload',
          [{ path: '$.idempotencyKey', message: 'reused with a different payload' }],
        );
      }
      return {
        ok: true,
        status: 200,
        body: {
          ...stored.response,
          receipt: { ...stored.response.receipt, replayed: true },
        },
      };
    }

    if (!isStrictlyPositiveDecimal(command.payload.parameters.multiplier)) {
      return failure(422, 'DOMAIN_GUARD_VIOLATION', 'parameters.multiplier must be strictly greater than 0', [
        { path: '$.payload.parameters.multiplier', message: 'must be strictly greater than 0' },
      ]);
    }

    const revision = await deps.repo.getRevision(command.payload.definition.id);
    if (revision === undefined) {
      return failure(
        404,
        'RULE_REVISION_NOT_FOUND',
        `business rule revision ${command.payload.definition.id} was not found`,
        [{ path: '$.payload.definition.id', message: 'unknown business_rule_revision id' }],
      );
    }

    const control = await deps.repo.getControl(command.payload.parameterFamily);
    if (control === undefined) {
      return failure(
        404,
        'RULE_CONTROL_NOT_FOUND',
        `rule revision control for parameter family ${command.payload.parameterFamily} was not found`,
        [{ path: '$.payload.parameterFamily', message: 'no rule_revision_control row for this family' }],
      );
    }

    const currentVersion = BigInt(revision.version);
    const expectedVersion = BigInt(command.payload.definition.expectedVersion);
    if (currentVersion !== expectedVersion) {
      return failure(
        409,
        'VERSION_CONFLICT',
        `expectedVersion ${command.payload.definition.expectedVersion} does not match committed version ${revision.version}`,
        [{ path: '$.payload.definition.expectedVersion', message: `committed version is ${revision.version}` }],
      );
    }

    const nextRevisionVersion = (currentVersion + 1n).toString();
    const nextControlVersion = (BigInt(control.committedVersion) + 1n).toString();

    await deps.repo.putRevision({
      ...revision,
      version: nextRevisionVersion,
      businessDate: command.businessDate,
      reason: command.reason,
      parameters: command.payload.parameters,
      lastIdempotencyKey: command.idempotencyKey,
    });
    await deps.repo.putControl({ ...control, committedVersion: nextControlVersion });

    const body: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId: newId(),
        commandCode: COMMAND_CODE,
        idempotencyKey: command.idempotencyKey,
        completedAt: formatTimestamp(now()),
        resultKind: 'native_rule_authored',
        replayed: false,
        affectedObjects: [
          {
            objectType: 'business_rule_revision',
            objectId: revision.id,
            revisionRef: { kind: 'cas', committedVersion: nextRevisionVersion },
          },
          {
            objectType: 'rule_revision_control',
            objectId: control.id,
            revisionRef: { kind: 'cas', committedVersion: nextControlVersion },
          },
        ],
      },
      result: {
        ruleRevisionId: revision.id,
        ruleVersion: nextRevisionVersion,
      },
    };

    await deps.repo.putIdempotencyRecord({
      idempotencyKey: command.idempotencyKey,
      requestHash,
      response: body,
      createdAt: body.receipt.completedAt,
    });

    return { ok: true, status: 200, body };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unexpected persistence error';
    return failure(500, 'INTERNAL_ERROR', message, []);
  }
}

export default createDraftEnergyMeterRule;
