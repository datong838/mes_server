/**
 * rule.equivalence.createDraft —— 创建等价规则草稿（原生规则编写命令）。
 *
 * 分层（同一文件内，职责清晰）：
 *  - handler：入参结构校验（对齐冻结的 request.schema.json）+ 编排；错误码
 *    VALIDATION_ERROR / IDEMPOTENCY_CONFLICT / VERSION_CONFLICT；
 *  - service：幂等判定（idempotencyKey + 请求指纹）、CAS 版本推进、回执组装；
 *  - repo：InMemoryRuleEquivalenceRepo（幂等表、规则版本表、控制对象版本序列）。
 *
 * 契约（只读）：cloud/contracts/schemas/rule.equivalence.createDraft.{request,response}.schema.json
 */

export const COMMAND_CODE = 'rule.equivalence.createDraft' as const;
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;
export const MAX_BIGINT_DECIMAL = '9223372036854775807' as const;

const MAX_BIGINT_VALUE = BigInt(MAX_BIGINT_DECIMAL);

export type CommandErrorCode = 'VALIDATION_ERROR' | 'IDEMPOTENCY_CONFLICT' | 'VERSION_CONFLICT';

export class CommandError extends Error {
  readonly code: CommandErrorCode;
  readonly details: readonly string[];

  constructor(code: CommandErrorCode, message: string, details: readonly string[] = []) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.details = details;
  }
}

export interface RuleDefinitionRef {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface VersionedObjectRef {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface EquivalenceParameters {
  readonly purpose: 'statistics' | 'manufacturing';
  readonly direction: 'symmetric' | 'directed';
  readonly quantityRatio: string;
  readonly uom: VersionedObjectRef;
  readonly transitivity: 'explicit_only';
  readonly evidencePolicyRevision: VersionedObjectRef;
}

export interface CreateDraftScope {
  readonly legalEntityIds: readonly string[];
  readonly siteIds?: readonly string[];
}

export interface CreateDraftPayload {
  readonly parameterFamily: 'equivalence';
  readonly definition: RuleDefinitionRef;
  readonly profileAdoptionId?: string;
  readonly engineManifestRevisionId?: string;
  readonly parameters: EquivalenceParameters;
  readonly scope: CreateDraftScope;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: CreateDraftPayload;
}

export interface CasRevisionRef {
  readonly kind: 'cas';
  readonly committedVersion: string;
}

export interface AffectedObject {
  readonly objectType: 'business_rule_revision' | 'rule_revision_control';
  readonly objectId: string;
  readonly revisionRef: CasRevisionRef;
}

export interface CreateDraftReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly completedAt: string;
  readonly resultKind: 'native_rule_authored';
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObject[];
}

export interface CreateDraftResult {
  readonly ruleRevisionId: string;
  readonly ruleVersion: string;
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: CreateDraftReceipt;
  readonly result: CreateDraftResult;
}

/* ------------------------------------------------------------------ 校验层 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BIGINT_RE = /^[1-9][0-9]{0,18}$/;
const QUANTITY_RATIO_RE = /^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,6})?$/;

const REQUEST_KEYS: readonly string[] = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'];
const PAYLOAD_KEYS: readonly string[] = [
  'parameterFamily',
  'definition',
  'profileAdoptionId',
  'engineManifestRevisionId',
  'parameters',
  'scope',
];
const PARAMETER_KEYS: readonly string[] = [
  'purpose',
  'direction',
  'quantityRatio',
  'uom',
  'transitivity',
  'evidencePolicyRevision',
];
const SCOPE_KEYS: readonly string[] = ['legalEntityIds', 'siteIds'];
const OBJECT_REF_KEYS: readonly string[] = ['id', 'expectedVersion'];
const DEFINITION_KEYS: readonly string[] = ['id', 'expectedVersion'];

function invalid(path: string, message: string): CommandError {
  return new CommandError('VALIDATION_ERROR', `invalid request: ${path} ${message}`, [`${path}: ${message}`]);
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(path, 'must be an object');
  }
  return value as Record<string, unknown>;
}

function requireExactKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw invalid(path, `has unexpected property "${key}"`);
    }
  }
}

function requireString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    throw invalid(path, 'must be a string');
  }
  if (value.length < minLength || value.length > maxLength) {
    throw invalid(path, `length must be between ${minLength} and ${maxLength}`);
  }
  return value;
}

function requireEnum<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw invalid(path, `must be one of ${allowed.map((item) => `"${item}"`).join(', ')}`);
  }
  return value as T;
}

function requireUuid(value: unknown, path: string): string {
  const raw = requireString(value, path, 1, 64);
  if (!UUID_RE.test(raw)) {
    throw invalid(path, 'must be a uuid');
  }
  return raw;
}

function requireBigintString(value: unknown, path: string): string {
  const raw = requireString(value, path, 1, 19);
  if (!BIGINT_RE.test(raw)) {
    throw invalid(path, 'must be a positive BIGINT decimal string without leading zeros');
  }
  if (BigInt(raw) > MAX_BIGINT_VALUE) {
    throw invalid(path, `must not exceed ${MAX_BIGINT_DECIMAL}`);
  }
  return raw;
}

function requirePositiveInt(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalid(path, 'must be an integer greater than or equal to 1');
  }
  return value;
}

function requireDateString(value: unknown, path: string): string {
  const raw = requireString(value, path, 10, 10);
  if (!DATE_RE.test(raw)) {
    throw invalid(path, 'must be an ISO date (YYYY-MM-DD)');
  }
  const year = Number.parseInt(raw.slice(0, 4), 10);
  const month = Number.parseInt(raw.slice(5, 7), 10);
  const day = Number.parseInt(raw.slice(8, 10), 10);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
    throw invalid(path, 'must be a real calendar date');
  }
  return raw;
}

function requireUuidArray(value: unknown, path: string, minItems: number, maxItems: number): string[] {
  if (!Array.isArray(value)) {
    throw invalid(path, 'must be an array');
  }
  const items = value as readonly unknown[];
  if (items.length < minItems || items.length > maxItems) {
    throw invalid(path, `must contain between ${minItems} and ${maxItems} items`);
  }
  const collected: string[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = requireUuid(items[index], `${path}[${index}]`);
    if (collected.includes(item)) {
      throw invalid(`${path}[${index}]`, 'must be unique');
    }
    collected.push(item);
  }
  return collected;
}

function parseDefinition(value: unknown, path: string): RuleDefinitionRef {
  const obj = requireRecord(value, path);
  requireExactKeys(obj, DEFINITION_KEYS, path);
  return {
    id: requireUuid(obj.id, `${path}.id`),
    expectedVersion: requireBigintString(obj.expectedVersion, `${path}.expectedVersion`),
  };
}

function parseObjectRef(value: unknown, path: string): VersionedObjectRef {
  const obj = requireRecord(value, path);
  requireExactKeys(obj, OBJECT_REF_KEYS, path);
  return {
    id: requireUuid(obj.id, `${path}.id`),
    expectedVersion: requirePositiveInt(obj.expectedVersion, `${path}.expectedVersion`),
  };
}

function parseParameters(value: unknown, path: string): EquivalenceParameters {
  const obj = requireRecord(value, path);
  requireExactKeys(obj, PARAMETER_KEYS, path);

  const purpose = requireEnum(obj.purpose, ['statistics', 'manufacturing'] as const, `${path}.purpose`);
  const direction = requireEnum(obj.direction, ['symmetric', 'directed'] as const, `${path}.direction`);
  const quantityRatio = requireString(obj.quantityRatio, `${path}.quantityRatio`, 1, 13);
  if (!QUANTITY_RATIO_RE.test(quantityRatio)) {
    throw invalid(`${path}.quantityRatio`, 'must match numeric(12,6) decimal pattern');
  }
  const transitivity = requireEnum(obj.transitivity, ['explicit_only'] as const, `${path}.transitivity`);

  return {
    purpose,
    direction,
    quantityRatio,
    uom: parseObjectRef(obj.uom, `${path}.uom`),
    transitivity,
    evidencePolicyRevision: parseObjectRef(obj.evidencePolicyRevision, `${path}.evidencePolicyRevision`),
  };
}

function parseScope(value: unknown, path: string): CreateDraftScope {
  const obj = requireRecord(value, path);
  requireExactKeys(obj, SCOPE_KEYS, path);

  const scope: { legalEntityIds: string[]; siteIds?: string[] } = {
    legalEntityIds: requireUuidArray(obj.legalEntityIds, `${path}.legalEntityIds`, 1, 500),
  };
  if (obj.siteIds !== undefined) {
    scope.siteIds = requireUuidArray(obj.siteIds, `${path}.siteIds`, 1, 500);
  }
  return scope;
}

function parsePayload(value: unknown, path: string): CreateDraftPayload {
  const obj = requireRecord(value, path);
  requireExactKeys(obj, PAYLOAD_KEYS, path);

  if (obj.parameterFamily !== 'equivalence') {
    throw invalid(`${path}.parameterFamily`, 'must equal "equivalence"');
  }

  const payload: {
    parameterFamily: 'equivalence';
    definition: RuleDefinitionRef;
    profileAdoptionId?: string;
    engineManifestRevisionId?: string;
    parameters: EquivalenceParameters;
    scope: CreateDraftScope;
  } = {
    parameterFamily: 'equivalence',
    definition: parseDefinition(obj.definition, `${path}.definition`),
    parameters: parseParameters(obj.parameters, `${path}.parameters`),
    scope: parseScope(obj.scope, `${path}.scope`),
  };

  if (obj.profileAdoptionId !== undefined) {
    payload.profileAdoptionId = requireUuid(obj.profileAdoptionId, `${path}.profileAdoptionId`);
  }
  if (obj.engineManifestRevisionId !== undefined) {
    payload.engineManifestRevisionId = requireUuid(obj.engineManifestRevisionId, `${path}.engineManifestRevisionId`);
  }
  return payload;
}

export function parseCreateDraftRequest(input: unknown): CreateDraftRequest {
  const root = requireRecord(input, '$');
  requireExactKeys(root, REQUEST_KEYS, '$');

  if (root.schemaVersion !== SCHEMA_VERSION) {
    throw invalid('$.schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = requireString(root.idempotencyKey, '$.idempotencyKey', 1, 128);
  const businessDate = requireDateString(root.businessDate, '$.businessDate');
  const reason = requireString(root.reason, '$.reason', 1, 2000);
  const payload = parsePayload(root.payload, '$.payload');

  return { schemaVersion: SCHEMA_VERSION, idempotencyKey, businessDate, reason, payload };
}

/* ------------------------------------------------------------- 工具函数层 */

let prngState = 0x9e3779b9;

function nextRandomHex(): number {
  prngState ^= prngState << 13;
  prngState >>>= 0;
  prngState ^= prngState >>> 17;
  prngState ^= prngState << 5;
  prngState >>>= 0;
  return prngState;
}

export function uuidV4Like(): string {
  let hex = '';
  while (hex.length < 32) {
    hex += nextRandomHex().toString(16).padStart(8, '0');
  }
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function stableHash(input: string): string {
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    first ^= code;
    first = Math.imul(first, 0x01000193) >>> 0;
    second = (second + code) >>> 0;
    second = Math.imul(second, 0x85ebca6b) >>> 0;
  }
  return `${first.toString(16).padStart(8, '0')}${second.toString(16).padStart(8, '0')}`;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (typeof value === 'object' && value !== null) {
    const source = value as Record<string, unknown>;
    const ordered: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry !== undefined) {
        ordered[key] = canonicalize(entry);
      }
    }
    return ordered;
  }
  return value;
}

function hashRequest(request: CreateDraftRequest): string {
  return stableHash(JSON.stringify(canonicalize(request)));
}

function formatTimestamp(date: Date): string {
  const iso = date.toISOString();
  const dotIndex = iso.indexOf('.');
  const head = dotIndex === -1 ? iso.slice(0, 19) : iso.slice(0, dotIndex);
  const millis = dotIndex === -1 ? '000' : iso.slice(dotIndex + 1, dotIndex + 4).padEnd(3, '0');
  return `${head}.${millis}000Z`;
}

/* ------------------------------------------------------------------ repo 层 */

export interface IdempotencyRecord {
  readonly requestHash: string;
  readonly response: CreateDraftResponse;
}

export interface StoredRuleRevision {
  readonly committedVersion: string;
  readonly request: CreateDraftRequest;
}

export interface RuleEquivalenceRepo {
  readonly controlObjectId: string;
  getRevisionVersion(ruleRevisionId: string): string | undefined;
  putRevision(ruleRevisionId: string, committedVersion: string, request: CreateDraftRequest): void;
  nextControlVersion(): string;
  getIdempotencyRecord(idempotencyKey: string): IdempotencyRecord | undefined;
  putIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): void;
}

export class InMemoryRuleEquivalenceRepo implements RuleEquivalenceRepo {
  readonly controlObjectId: string;

  private readonly revisions = new Map<string, StoredRuleRevision>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private controlVersion = 0n;

  constructor(options: { controlObjectId?: string } = {}) {
    this.controlObjectId = options.controlObjectId ?? uuidV4Like();
  }

  getRevisionVersion(ruleRevisionId: string): string | undefined {
    return this.revisions.get(ruleRevisionId)?.committedVersion;
  }

  getRevision(ruleRevisionId: string): StoredRuleRevision | undefined {
    return this.revisions.get(ruleRevisionId);
  }

  putRevision(ruleRevisionId: string, committedVersion: string, request: CreateDraftRequest): void {
    this.revisions.set(ruleRevisionId, { committedVersion, request });
  }

  nextControlVersion(): string {
    this.controlVersion += 1n;
    return this.controlVersion.toString();
  }

  getIdempotencyRecord(idempotencyKey: string): IdempotencyRecord | undefined {
    return this.idempotency.get(idempotencyKey);
  }

  putIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): void {
    this.idempotency.set(idempotencyKey, record);
  }
}

/* --------------------------------------------------------------- service 层 */

export interface CreateDraftServiceContext {
  readonly repo: RuleEquivalenceRepo;
  readonly now: () => Date;
  readonly newId: () => string;
}

function replayResponse(response: CreateDraftResponse): CreateDraftResponse {
  return { ...response, receipt: { ...response.receipt, replayed: true } };
}

export function createDraft(input: unknown, context: CreateDraftServiceContext): CreateDraftResponse {
  const request = parseCreateDraftRequest(input);
  const requestHash = hashRequest(request);

  const cached = context.repo.getIdempotencyRecord(request.idempotencyKey);
  if (cached !== undefined) {
    if (cached.requestHash !== requestHash) {
      throw new CommandError(
        'IDEMPOTENCY_CONFLICT',
        `idempotencyKey "${request.idempotencyKey}" was already used with a different request body`,
      );
    }
    return replayResponse(cached.response);
  }

  const ruleRevisionId = request.payload.definition.id;
  const expectedVersion = request.payload.definition.expectedVersion;
  const currentVersion = context.repo.getRevisionVersion(ruleRevisionId) ?? '1';
  if (currentVersion !== expectedVersion) {
    throw new CommandError(
      'VERSION_CONFLICT',
      `expectedVersion ${expectedVersion} does not match current version ${currentVersion} of rule revision ${ruleRevisionId}`,
    );
  }

  const committedVersion = (BigInt(currentVersion) + 1n).toString();
  const controlCommittedVersion = context.repo.nextControlVersion();
  const receiptId = context.newId();
  const completedAt = formatTimestamp(context.now());

  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      completedAt,
      resultKind: 'native_rule_authored',
      replayed: false,
      affectedObjects: [
        {
          objectType: 'business_rule_revision',
          objectId: ruleRevisionId,
          revisionRef: { kind: 'cas', committedVersion },
        },
        {
          objectType: 'rule_revision_control',
          objectId: context.repo.controlObjectId,
          revisionRef: { kind: 'cas', committedVersion: controlCommittedVersion },
        },
      ],
    },
    result: { ruleRevisionId, ruleVersion: committedVersion },
  };

  context.repo.putRevision(ruleRevisionId, committedVersion, request);
  context.repo.putIdempotencyRecord(request.idempotencyKey, { requestHash, response });

  return response;
}

/* ---------------------------------------------------------------- handler 层 */

export type CreateDraftHandler = (input: unknown) => CreateDraftResponse;

export interface CreateDraftHandlerDeps {
  readonly repo?: RuleEquivalenceRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export function createDraftHandler(deps: CreateDraftHandlerDeps = {}): CreateDraftHandler {
  const context: CreateDraftServiceContext = {
    repo: deps.repo ?? new InMemoryRuleEquivalenceRepo(),
    now: deps.now ?? (() => new Date()),
    newId: deps.newId ?? (() => uuidV4Like()),
  };
  return (input: unknown): CreateDraftResponse => createDraft(input, context);
}

export const handleCreateDraft: CreateDraftHandler = createDraftHandler();
