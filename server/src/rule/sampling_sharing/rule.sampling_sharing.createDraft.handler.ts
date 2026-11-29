import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.sampling_sharing.createDraft';
export const REQUEST_SCHEMA_VERSION = 'u21-native-rule-authoring.2';
export const PARAMETER_FAMILY = 'sampling_sharing';
export const POLICY_SCHEMA_VERSION = 'quality.sampling-sharing-policy.1';

export const SHARING_MODES = ['independent', 'compatible_shared'] as const;
export type SharingMode = (typeof SHARING_MODES)[number];

export const REQUIRED_EQUAL_KEYS = [
  'methodRevisionId',
  'batchId',
  'uomId',
  'timeWindowKey',
  'destructive',
] as const;
export type RequiredEqualKey = (typeof REQUIRED_EQUAL_KEYS)[number];

export interface SamplingSharingParameters {
  schemaVersion: typeof POLICY_SCHEMA_VERSION;
  sharingMode: SharingMode;
  requiredEqual: RequiredEqualKey[];
  mismatchHandling: 'separate';
  minimumSizeMerge: 'maximum';
  requiredMerge: 'logical_or';
}

export interface RuleScope {
  legalEntityIds: string[];
  siteIds: string[];
  itemIds: string[];
  partnerIds: string[];
  specRevisionId: string | null;
}

export interface RuleDefinitionRef {
  id: string;
  expectedVersion: string;
}

export interface CreateDraftPayload {
  parameterFamily: typeof PARAMETER_FAMILY;
  definition: RuleDefinitionRef;
  profileAdoptionId: string | null;
  engineManifestRevisionId: string | null;
  parameters: SamplingSharingParameters;
  scope: RuleScope;
}

export interface CreateDraftRequest {
  schemaVersion: typeof REQUEST_SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: CreateDraftPayload;
}

export type AffectedObjectType = 'business_rule_revision' | 'rule_revision_control';

export interface CasRevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: CasRevisionRef;
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: 'native_rule_authored';
  replayed: boolean;
  affectedObjects: AffectedObject[];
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

export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'RULE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'INTERNAL_ERROR';

export interface FieldIssue {
  path: string;
  message: string;
}

export interface CommandFailure {
  code: ErrorCode;
  message: string;
  details: FieldIssue[];
}

export type CommandOutcome =
  | { ok: true; value: CreateDraftResponse }
  | { ok: false; error: CommandFailure };

export class CommandError extends Error {
  readonly code: ErrorCode;
  readonly details: FieldIssue[];

  constructor(code: ErrorCode, message: string, details: FieldIssue[] = []) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.details = details;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BIGINT_PATTERN = /^[1-9][0-9]{0,18}$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_WITH_MILLIS_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{3})Z$/;
const MAX_INT64 = 9223372036854775807n;

function invalid(path: string, message: string): CommandError {
  return new CommandError('VALIDATION_FAILED', path + ': ' + message, [{ path, message }]);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(obj: Record<string, unknown>, path: string, allowed: readonly string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw invalid(path + '.' + key, 'is not an allowed property');
  }
}

function readString(obj: Record<string, unknown>, key: string, path: string): string {
  const value = obj[key];
  if (typeof value !== 'string') throw invalid(path + '.' + key, 'must be a string');
  return value;
}

function readBoundedString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  min: number,
  max: number,
): string {
  const value = readString(obj, key, path);
  if (value.length < min || value.length > max) {
    throw invalid(path + '.' + key, 'length must be between ' + min + ' and ' + max);
  }
  return value;
}

function readObjectField(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): Record<string, unknown> {
  const value = obj[key];
  if (!isPlainObject(value)) throw invalid(path + '.' + key, 'must be an object');
  return value;
}

function readConst<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  expected: T,
): T {
  const value = readString(obj, key, path);
  if (value !== expected) throw invalid(path + '.' + key, 'must equal "' + expected + '"');
  return expected;
}

function readEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  allowed: readonly T[],
): T {
  const value = readString(obj, key, path);
  const matched = allowed.find((candidate) => candidate === value);
  if (matched === undefined) {
    throw invalid(path + '.' + key, 'must be one of ' + allowed.join(', '));
  }
  return matched;
}

function readEnumArray<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  allowed: readonly T[],
  min: number,
): T[] {
  const value = obj[key];
  if (!Array.isArray(value)) throw invalid(path + '.' + key, 'must be an array');
  if (value.length < min) {
    throw invalid(path + '.' + key, 'must contain at least ' + min + ' item(s)');
  }
  const seen = new Set<string>();
  const items: T[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const raw: unknown = value[index];
    if (typeof raw !== 'string') throw invalid(path + '.' + key + '[' + index + ']', 'must be a string');
    const matched = allowed.find((candidate) => candidate === raw);
    if (matched === undefined) {
      throw invalid(path + '.' + key + '[' + index + ']', 'must be one of ' + allowed.join(', '));
    }
    if (seen.has(matched)) throw invalid(path + '.' + key + '[' + index + ']', 'must be unique');
    seen.add(matched);
    items.push(matched);
  }
  return items;
}

function readUuid(obj: Record<string, unknown>, key: string, path: string): string {
  const value = readString(obj, key, path);
  if (!UUID_PATTERN.test(value)) throw invalid(path + '.' + key, 'must be a uuid');
  return value;
}

function readOptionalUuid(obj: Record<string, unknown>, key: string, path: string): string | null {
  const value = obj[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw invalid(path + '.' + key, 'must be a uuid');
  }
  return value;
}

function readBigintString(obj: Record<string, unknown>, key: string, path: string): string {
  const value = readString(obj, key, path);
  if (!BIGINT_PATTERN.test(value)) {
    throw invalid(path + '.' + key, 'must be a positive BIGINT decimal string without leading zeros');
  }
  if (BigInt(value) > MAX_INT64) throw invalid(path + '.' + key, 'must not exceed int64 range');
  return value;
}

function readCalendarDate(obj: Record<string, unknown>, key: string, path: string): string {
  const value = readString(obj, key, path);
  const match = DATE_PATTERN.exec(value);
  if (match === null) throw invalid(path + '.' + key, 'must be a date in YYYY-MM-DD format');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw invalid(path + '.' + key, 'must be an existing calendar date');
  }
  return value;
}

function readUuidArray(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  min: number,
  max: number,
): string[] {
  const value = obj[key];
  if (!Array.isArray(value)) throw invalid(path + '.' + key, 'must be an array');
  if (value.length < min || value.length > max) {
    throw invalid(path + '.' + key, 'must contain between ' + min + ' and ' + max + ' item(s)');
  }
  const seen = new Set<string>();
  const items: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const raw: unknown = value[index];
    if (typeof raw !== 'string' || !UUID_PATTERN.test(raw)) {
      throw invalid(path + '.' + key + '[' + index + ']', 'must be a uuid');
    }
    if (seen.has(raw)) throw invalid(path + '.' + key + '[' + index + ']', 'must be unique');
    seen.add(raw);
    items.push(raw);
  }
  return items;
}

function readOptionalUuidArray(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  max: number,
): string[] {
  const value = obj[key];
  if (value === undefined || value === null) return [];
  return readUuidArray(obj, key, path, 0, max);
}

function parseParameters(obj: Record<string, unknown>): SamplingSharingParameters {
  const path = 'request.payload.parameters';
  rejectUnknownKeys(obj, path, [
    'schemaVersion',
    'sharingMode',
    'requiredEqual',
    'mismatchHandling',
    'minimumSizeMerge',
    'requiredMerge',
  ]);
  return {
    schemaVersion: readConst(obj, 'schemaVersion', path, POLICY_SCHEMA_VERSION),
    sharingMode: readEnum(obj, 'sharingMode', path, SHARING_MODES),
    requiredEqual: readEnumArray(obj, 'requiredEqual', path, REQUIRED_EQUAL_KEYS, 1),
    mismatchHandling: readConst(obj, 'mismatchHandling', path, 'separate'),
    minimumSizeMerge: readConst(obj, 'minimumSizeMerge', path, 'maximum'),
    requiredMerge: readConst(obj, 'requiredMerge', path, 'logical_or'),
  };
}

function parseScope(obj: Record<string, unknown>): RuleScope {
  const path = 'request.payload.scope';
  return {
    legalEntityIds: readUuidArray(obj, 'legalEntityIds', path, 1, 500),
    siteIds: readOptionalUuidArray(obj, 'siteIds', path, 500),
    itemIds: readOptionalUuidArray(obj, 'itemIds', path, 500),
    partnerIds: readOptionalUuidArray(obj, 'partnerIds', path, 500),
    specRevisionId: readOptionalUuid(obj, 'specRevisionId', path),
  };
}

export function parseCreateDraftRequest(raw: unknown): CreateDraftRequest {
  if (!isPlainObject(raw)) throw invalid('request', 'must be an object');
  rejectUnknownKeys(raw, 'request', [
    'schemaVersion',
    'idempotencyKey',
    'businessDate',
    'reason',
    'payload',
  ]);

  const schemaVersion = readConst(raw, 'schemaVersion', 'request', REQUEST_SCHEMA_VERSION);
  const idempotencyKey = readBoundedString(raw, 'idempotencyKey', 'request', 1, 128);
  const businessDate = readCalendarDate(raw, 'businessDate', 'request');
  const reason = readBoundedString(raw, 'reason', 'request', 1, 2000);

  const payloadObject = readObjectField(raw, 'payload', 'request');
  rejectUnknownKeys(payloadObject, 'request.payload', [
    'parameterFamily',
    'definition',
    'profileAdoptionId',
    'engineManifestRevisionId',
    'parameters',
    'scope',
  ]);

  const parameterFamily = readConst(payloadObject, 'parameterFamily', 'request.payload', PARAMETER_FAMILY);

  const definitionObject = readObjectField(payloadObject, 'definition', 'request.payload');
  rejectUnknownKeys(definitionObject, 'request.payload.definition', ['id', 'expectedVersion']);
  const definition: RuleDefinitionRef = {
    id: readUuid(definitionObject, 'id', 'request.payload.definition'),
    expectedVersion: readBigintString(definitionObject, 'expectedVersion', 'request.payload.definition'),
  };

  const parametersObject = readObjectField(payloadObject, 'parameters', 'request.payload');
  const parameters = parseParameters(parametersObject);

  const scopeObject = readObjectField(payloadObject, 'scope', 'request.payload');
  const scope = parseScope(scopeObject);

  return {
    schemaVersion,
    idempotencyKey,
    businessDate,
    reason,
    payload: {
      parameterFamily,
      definition,
      profileAdoptionId: readOptionalUuid(payloadObject, 'profileAdoptionId', 'request.payload'),
      engineManifestRevisionId: readOptionalUuid(
        payloadObject,
        'engineManifestRevisionId',
        'request.payload',
      ),
      parameters,
      scope,
    },
  };
}

function fingerprintOf(request: CreateDraftRequest): string {
  const canonical = {
    schemaVersion: request.schemaVersion,
    businessDate: request.businessDate,
    reason: request.reason,
    payload: {
      parameterFamily: request.payload.parameterFamily,
      definition: {
        id: request.payload.definition.id,
        expectedVersion: request.payload.definition.expectedVersion,
      },
      profileAdoptionId: request.payload.profileAdoptionId,
      engineManifestRevisionId: request.payload.engineManifestRevisionId,
      parameters: {
        schemaVersion: request.payload.parameters.schemaVersion,
        sharingMode: request.payload.parameters.sharingMode,
        requiredEqual: [...request.payload.parameters.requiredEqual].sort(),
        mismatchHandling: request.payload.parameters.mismatchHandling,
        minimumSizeMerge: request.payload.parameters.minimumSizeMerge,
        requiredMerge: request.payload.parameters.requiredMerge,
      },
      scope: {
        legalEntityIds: [...request.payload.scope.legalEntityIds].sort(),
        siteIds: [...request.payload.scope.siteIds].sort(),
        itemIds: [...request.payload.scope.itemIds].sort(),
        partnerIds: [...request.payload.scope.partnerIds].sort(),
        specRevisionId: request.payload.scope.specRevisionId,
      },
    },
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function nextVersion(current: string): string {
  if (!BIGINT_PATTERN.test(current)) {
    throw new CommandError('INTERNAL_ERROR', 'stored version "' + current + '" is not a valid BIGINT');
  }
  const next = BigInt(current) + 1n;
  if (next > MAX_INT64) {
    throw new CommandError('VERSION_CONFLICT', 'rule revision version space is exhausted');
  }
  return next.toString();
}

function formatMicroUtc(date: Date): string {
  const iso = date.toISOString();
  const match = ISO_WITH_MILLIS_PATTERN.exec(iso);
  const seconds = match === null ? undefined : match[1];
  const millis = match === null ? undefined : match[2];
  if (seconds === undefined || millis === undefined) {
    throw new CommandError('INTERNAL_ERROR', 'clock produced an unexpected timestamp: ' + iso);
  }
  return seconds + '.' + millis + '000Z';
}

function replay(response: CreateDraftResponse): CreateDraftResponse {
  return {
    status: 'completed',
    receipt: {
      ...response.receipt,
      replayed: true,
      affectedObjects: response.receipt.affectedObjects.map((affected) => ({
        objectType: affected.objectType,
        objectId: affected.objectId,
        revisionRef: { kind: 'cas', committedVersion: affected.revisionRef.committedVersion },
      })),
    },
    result: { ...response.result },
  };
}

function toFailure(error: unknown): CommandFailure {
  if (error instanceof CommandError) {
    return { code: error.code, message: error.message, details: [...error.details] };
  }
  const message = error instanceof Error ? error.message : 'unexpected failure';
  return { code: 'INTERNAL_ERROR', message, details: [] };
}

export interface StoredReceipt {
  idempotencyKey: string;
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface DraftCommandRepo {
  findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined>;
  saveReceipt(record: StoredReceipt): Promise<void>;
  getCurrentRuleVersion(ruleId: string): Promise<string | undefined>;
  setRuleVersion(ruleId: string, version: string): Promise<void>;
}

export class InMemoryDraftCommandRepo implements DraftCommandRepo {
  private readonly receipts = new Map<string, StoredReceipt>();
  private readonly ruleVersions = new Map<string, string>();

  seedRule(ruleId: string, currentVersion: string): void {
    this.ruleVersions.set(ruleId, currentVersion);
  }

  async findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
    return this.receipts.get(idempotencyKey);
  }

  async saveReceipt(record: StoredReceipt): Promise<void> {
    this.receipts.set(record.idempotencyKey, record);
  }

  async getCurrentRuleVersion(ruleId: string): Promise<string | undefined> {
    return this.ruleVersions.get(ruleId);
  }

  async setRuleVersion(ruleId: string, version: string): Promise<void> {
    this.ruleVersions.set(ruleId, version);
  }
}

export interface HandlerDeps {
  repo: DraftCommandRepo;
  clock?: () => Date;
  newId?: () => string;
}

export class CreateDraftHandler {
  private readonly repo: DraftCommandRepo;
  private readonly clock: () => Date;
  private readonly newId: () => string;

  constructor(deps: HandlerDeps) {
    this.repo = deps.repo;
    this.clock = deps.clock ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async execute(raw: unknown): Promise<CommandOutcome> {
    try {
      const request = parseCreateDraftRequest(raw);
      return { ok: true, value: await this.handle(request) };
    } catch (error) {
      return { ok: false, error: toFailure(error) };
    }
  }

  private async handle(request: CreateDraftRequest): Promise<CreateDraftResponse> {
    const fingerprint = fingerprintOf(request);

    const stored = await this.repo.findReceipt(request.idempotencyKey);
    if (stored !== undefined) {
      if (stored.fingerprint !== fingerprint) {
        throw new CommandError(
          'IDEMPOTENCY_KEY_REUSED',
          'idempotencyKey "' + request.idempotencyKey + '" was already used for a different request',
          [{ path: 'idempotencyKey', message: 'already used with a different request payload' }],
        );
      }
      return replay(stored.response);
    }

    const ruleId = request.payload.definition.id;
    const currentVersion = await this.repo.getCurrentRuleVersion(ruleId);
    if (currentVersion === undefined) {
      throw new CommandError('RULE_NOT_FOUND', 'rule definition ' + ruleId + ' does not exist', [
        { path: 'payload.definition.id', message: 'unknown rule definition' },
      ]);
    }
    if (currentVersion !== request.payload.definition.expectedVersion) {
      throw new CommandError(
        'VERSION_CONFLICT',
        'expectedVersion ' +
          request.payload.definition.expectedVersion +
          ' does not match current version ' +
          currentVersion +
          ' of rule definition ' +
          ruleId,
        [{ path: 'payload.definition.expectedVersion', message: 'stale expectedVersion' }],
      );
    }

    const committedVersion = nextVersion(currentVersion);
    const ruleRevisionId = this.newId();
    const ruleControlId = this.newId();
    const receiptId = this.newId();
    const completedAt = formatMicroUtc(this.clock());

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
            objectId: ruleControlId,
            revisionRef: { kind: 'cas', committedVersion },
          },
        ],
      },
      result: { ruleRevisionId, ruleVersion: committedVersion },
    };

    await this.repo.saveReceipt({ idempotencyKey: request.idempotencyKey, fingerprint, response });
    await this.repo.setRuleVersion(ruleId, committedVersion);
    return response;
  }
}

export function createDraftHandler(deps: HandlerDeps): CreateDraftHandler {
  return new CreateDraftHandler(deps);
}
