/**
 * MES rule domain — command `rule.sharedAllocation.createDraft`.
 *
 * Layering kept inside one file (allowed by the task card):
 *   handler -> parseCreateDraftRequest / handleCreateSharedAllocationDraft (input validation + orchestration)
 *   service -> applyCreateDraft (idempotency, CAS on definition version, revision versioning)
 *   repo    -> DraftStore + InMemoryDraftStore (data access)
 *
 * The request/response shapes are frozen by
 * cloud/contracts/schemas/rule.sharedAllocation.createDraft.{request,response}.schema.json
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.sharedAllocation.createDraft' as const;
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;
export const MAX_BIGINT_DECIMAL = '9223372036854775807';

export type SharedAllocationMethod = 'proportional' | 'due_date' | 'explicit';
export type SharedAllocationRemainder =
  | 'explicit_residual'
  | 'largest_remainder'
  | 'approved_priority';
export type SharedAllocationOrderTieBreak = 'stable_source_id' | 'explicit_priority';
export type RuleRevisionObjectType = 'business_rule_revision' | 'rule_revision_control';

export const SHARED_ALLOCATION_METHODS: readonly SharedAllocationMethod[] = [
  'proportional',
  'due_date',
  'explicit',
];
export const SHARED_ALLOCATION_REMAINDERS: readonly SharedAllocationRemainder[] = [
  'explicit_residual',
  'largest_remainder',
  'approved_priority',
];
export const SHARED_ALLOCATION_ORDER_TIE_BREAKS: readonly SharedAllocationOrderTieBreak[] = [
  'stable_source_id',
  'explicit_priority',
];

export type RuleErrorCode =
  | 'E_INPUT_INVALID'
  | 'E_IDEMPOTENCY_CONFLICT'
  | 'E_VERSION_CONFLICT';

export class RuleCommandError extends Error {
  readonly code: RuleErrorCode;
  readonly path: string | undefined;

  constructor(code: RuleErrorCode, message: string, path?: string) {
    super(message);
    this.name = 'RuleCommandError';
    this.code = code;
    this.path = path;
  }
}

/* ------------------------------------------------------------------ *
 * Request DTO (frozen contract)
 * ------------------------------------------------------------------ */

export interface MinimumUnit {
  value: string;
  uomId: string;
}

export interface WeightDefinitionRevision {
  id: string;
  expectedVersion: number;
}

export interface SharedAllocationParameters {
  method: SharedAllocationMethod;
  minimumUnit: MinimumUnit;
  weightDefinitionRevision: WeightDefinitionRevision;
  remainder: SharedAllocationRemainder;
  orderTieBreak: SharedAllocationOrderTieBreak;
}

export interface SharedAllocationScope {
  legalEntityIds: string[];
}

export interface SharedAllocationDefinition {
  id: string;
  /** Positive BIGINT carried as a decimal string, never a JS number. */
  expectedVersion: string;
}

export interface CreateDraftPayload {
  parameterFamily: 'sharedAllocation';
  definition: SharedAllocationDefinition;
  profileAdoptionId?: string | undefined;
  engineManifestRevisionId?: string | undefined;
  parameters: SharedAllocationParameters;
  scope: SharedAllocationScope;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: CreateDraftPayload;
}

/* ------------------------------------------------------------------ *
 * Response DTO (frozen contract)
 * ------------------------------------------------------------------ */

export interface AffectedObject {
  objectType: RuleRevisionObjectType;
  objectId: string;
  revisionRef: {
    kind: 'cas';
    committedVersion: string;
  };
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

/* ------------------------------------------------------------------ *
 * Repo layer
 * ------------------------------------------------------------------ */

export interface RuleRevisionRecord {
  ruleRevisionId: string;
  definitionId: string;
  ruleVersion: string;
  businessDate: string;
  reason: string;
  method: SharedAllocationMethod;
  remainder: SharedAllocationRemainder;
  orderTieBreak: SharedAllocationOrderTieBreak;
  createdAt: string;
}

export interface ControlRecord {
  controlId: string;
  definitionId: string;
  version: string;
}

export interface DraftCommandRecord {
  idempotencyKey: string;
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface DraftStore {
  findCommand(idempotencyKey: string): Promise<DraftCommandRecord | undefined>;
  saveCommand(record: DraftCommandRecord): Promise<void>;
  getControl(definitionId: string): Promise<ControlRecord | undefined>;
  saveControl(record: ControlRecord): Promise<void>;
  saveRuleRevision(record: RuleRevisionRecord): Promise<void>;
}

export class InMemoryDraftStore implements DraftStore {
  private readonly commands = new Map<string, DraftCommandRecord>();
  private readonly controls = new Map<string, ControlRecord>();
  private readonly ruleRevisions = new Map<string, RuleRevisionRecord>();

  async findCommand(idempotencyKey: string): Promise<DraftCommandRecord | undefined> {
    return this.commands.get(idempotencyKey);
  }

  async saveCommand(record: DraftCommandRecord): Promise<void> {
    this.commands.set(record.idempotencyKey, record);
  }

  async getControl(definitionId: string): Promise<ControlRecord | undefined> {
    return this.controls.get(definitionId);
  }

  async saveControl(record: ControlRecord): Promise<void> {
    this.controls.set(record.definitionId, record);
  }

  async saveRuleRevision(record: RuleRevisionRecord): Promise<void> {
    this.ruleRevisions.set(record.ruleRevisionId, record);
  }

  listRuleRevisions(): RuleRevisionRecord[] {
    return Array.from(this.ruleRevisions.values());
  }

  listControls(): ControlRecord[] {
    return Array.from(this.controls.values());
  }
}

/* ------------------------------------------------------------------ *
 * Handler context
 * ------------------------------------------------------------------ */

export interface HandlerContext {
  now(): Date;
  newId(): string;
  store: DraftStore;
}

export function createHandlerContext(store?: DraftStore): HandlerContext {
  return {
    now: () => new Date(),
    newId: () => randomUUID(),
    store: store ?? new InMemoryDraftStore(),
  };
}

/* ------------------------------------------------------------------ *
 * Validation helpers
 * ------------------------------------------------------------------ */

const REQUEST_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'payload',
];
const PAYLOAD_KEYS: readonly string[] = [
  'parameterFamily',
  'definition',
  'profileAdoptionId',
  'engineManifestRevisionId',
  'parameters',
  'scope',
];
const DEFINITION_KEYS: readonly string[] = ['id', 'expectedVersion'];
const PARAMETER_KEYS: readonly string[] = [
  'method',
  'minimumUnit',
  'weightDefinitionRevision',
  'remainder',
  'orderTieBreak',
];
const MINIMUM_UNIT_KEYS: readonly string[] = ['value', 'uomId'];
const WEIGHT_KEYS: readonly string[] = ['id', 'expectedVersion'];
const SCOPE_KEYS: readonly string[] = ['legalEntityIds'];

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const POSITIVE_BIGINT_RE = /^[1-9][0-9]{0,18}$/;
const QUANTITY_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const ZERO_QUANTITY_RE = /^0(?:\.0{1,6})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function fail(code: RuleErrorCode, path: string, message: string): never {
  throw new RuleCommandError(code, `${path}: ${message}`, path);
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('E_INPUT_INVALID', path, 'must be an object');
  }
  return value as Record<string, unknown>;
}

function assertNoExtraKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      fail('E_INPUT_INVALID', `${path}.${key}`, 'is not an allowed property');
    }
  }
}

function asBoundedString(value: unknown, path: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    fail('E_INPUT_INVALID', path, 'must be a string');
  }
  if (value.length < min || value.length > max) {
    fail('E_INPUT_INVALID', path, `length must be between ${min} and ${max}`);
  }
  return value;
}

function asUuid(value: unknown, path: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    fail('E_INPUT_INVALID', path, 'must be a uuid');
  }
  return value;
}

function asEnum<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    fail('E_INPUT_INVALID', path, `must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

function exceedsBigintRange(value: string): boolean {
  return (
    value.length > MAX_BIGINT_DECIMAL.length ||
    (value.length === MAX_BIGINT_DECIMAL.length && value > MAX_BIGINT_DECIMAL)
  );
}

function asBigintString(value: unknown, path: string): string {
  if (typeof value !== 'string' || !POSITIVE_BIGINT_RE.test(value)) {
    fail('E_INPUT_INVALID', path, 'must be a positive decimal integer string without leading zeros');
  }
  if (exceedsBigintRange(value)) {
    fail('E_INPUT_INVALID', path, `must not exceed ${MAX_BIGINT_DECIMAL}`);
  }
  return value;
}

function asQuantity(value: unknown, path: string): string {
  if (typeof value !== 'string' || !QUANTITY_RE.test(value)) {
    fail('E_INPUT_INVALID', path, 'must be a decimal quantity with at most 6 fractional digits');
  }
  if (ZERO_QUANTITY_RE.test(value)) {
    fail('E_INPUT_INVALID', path, 'must be strictly greater than zero');
  }
  return value;
}

function asPositiveInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    fail('E_INPUT_INVALID', path, 'must be an integer greater than or equal to 1');
  }
  return value;
}

function asDate(value: unknown, path: string): string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    fail('E_INPUT_INVALID', path, 'must be a calendar date formatted YYYY-MM-DD');
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const probe = new Date(0);
  probe.setUTCHours(0, 0, 0, 0);
  probe.setUTCFullYear(year, month - 1, day);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    fail('E_INPUT_INVALID', path, 'is not a valid calendar date');
  }
  return value;
}

function asUuidArray(value: unknown, path: string, min: number, max: number): string[] {
  if (!Array.isArray(value)) {
    fail('E_INPUT_INVALID', path, 'must be an array');
  }
  const items = value as unknown[];
  if (items.length < min || items.length > max) {
    fail('E_INPUT_INVALID', path, `must contain between ${min} and ${max} items`);
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    const id = asUuid(items[index], `${path}[${index}]`);
    if (seen.has(id)) {
      fail('E_INPUT_INVALID', `${path}[${index}]`, 'duplicate item');
    }
    seen.add(id);
    result.push(id);
  }
  return result;
}

/* ------------------------------------------------------------------ *
 * Handler: input validation
 * ------------------------------------------------------------------ */

export function parseCreateDraftRequest(input: unknown): CreateDraftRequest {
  const root = asObject(input, '$');
  assertNoExtraKeys(root, REQUEST_KEYS, '$');

  if (root.schemaVersion !== SCHEMA_VERSION) {
    fail('E_INPUT_INVALID', '$.schemaVersion', `must be ${SCHEMA_VERSION}`);
  }
  const idempotencyKey = asBoundedString(root.idempotencyKey, '$.idempotencyKey', 1, 128);
  const businessDate = asDate(root.businessDate, '$.businessDate');
  const reason = asBoundedString(root.reason, '$.reason', 1, 2000);

  const payloadRaw = asObject(root.payload, '$.payload');
  assertNoExtraKeys(payloadRaw, PAYLOAD_KEYS, '$.payload');
  if (payloadRaw.parameterFamily !== 'sharedAllocation') {
    fail('E_INPUT_INVALID', '$.payload.parameterFamily', 'must be sharedAllocation');
  }

  const definitionRaw = asObject(payloadRaw.definition, '$.payload.definition');
  assertNoExtraKeys(definitionRaw, DEFINITION_KEYS, '$.payload.definition');
  const definition: SharedAllocationDefinition = {
    id: asUuid(definitionRaw.id, '$.payload.definition.id'),
    expectedVersion: asBigintString(
      definitionRaw.expectedVersion,
      '$.payload.definition.expectedVersion',
    ),
  };

  const profileAdoptionId =
    payloadRaw.profileAdoptionId === undefined
      ? undefined
      : asUuid(payloadRaw.profileAdoptionId, '$.payload.profileAdoptionId');
  const engineManifestRevisionId =
    payloadRaw.engineManifestRevisionId === undefined
      ? undefined
      : asUuid(payloadRaw.engineManifestRevisionId, '$.payload.engineManifestRevisionId');

  const parametersRaw = asObject(payloadRaw.parameters, '$.payload.parameters');
  assertNoExtraKeys(parametersRaw, PARAMETER_KEYS, '$.payload.parameters');

  const method = asEnum(
    parametersRaw.method,
    SHARED_ALLOCATION_METHODS,
    '$.payload.parameters.method',
  );

  const minimumUnitRaw = asObject(
    parametersRaw.minimumUnit,
    '$.payload.parameters.minimumUnit',
  );
  assertNoExtraKeys(minimumUnitRaw, MINIMUM_UNIT_KEYS, '$.payload.parameters.minimumUnit');
  const minimumUnit: MinimumUnit = {
    value: asQuantity(minimumUnitRaw.value, '$.payload.parameters.minimumUnit.value'),
    uomId: asUuid(minimumUnitRaw.uomId, '$.payload.parameters.minimumUnit.uomId'),
  };

  const weightRaw = asObject(
    parametersRaw.weightDefinitionRevision,
    '$.payload.parameters.weightDefinitionRevision',
  );
  assertNoExtraKeys(
    weightRaw,
    WEIGHT_KEYS,
    '$.payload.parameters.weightDefinitionRevision',
  );
  const weightDefinitionRevision: WeightDefinitionRevision = {
    id: asUuid(weightRaw.id, '$.payload.parameters.weightDefinitionRevision.id'),
    expectedVersion: asPositiveInteger(
      weightRaw.expectedVersion,
      '$.payload.parameters.weightDefinitionRevision.expectedVersion',
    ),
  };

  const remainder = asEnum(
    parametersRaw.remainder,
    SHARED_ALLOCATION_REMAINDERS,
    '$.payload.parameters.remainder',
  );
  const orderTieBreak = asEnum(
    parametersRaw.orderTieBreak,
    SHARED_ALLOCATION_ORDER_TIE_BREAKS,
    '$.payload.parameters.orderTieBreak',
  );

  const scopeRaw = asObject(payloadRaw.scope, '$.payload.scope');
  assertNoExtraKeys(scopeRaw, SCOPE_KEYS, '$.payload.scope');
  const scope: SharedAllocationScope = {
    legalEntityIds: asUuidArray(scopeRaw.legalEntityIds, '$.payload.scope.legalEntityIds', 1, 500),
  };

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: {
      parameterFamily: 'sharedAllocation',
      definition,
      profileAdoptionId,
      engineManifestRevisionId,
      parameters: { method, minimumUnit, weightDefinitionRevision, remainder, orderTieBreak },
      scope,
    },
  };
}

/* ------------------------------------------------------------------ *
 * Service helpers
 * ------------------------------------------------------------------ */

/** Deterministic canonical fingerprint of a validated request. */
export function fingerprintOf(request: CreateDraftRequest): string {
  const parts: string[] = [
    request.schemaVersion,
    request.idempotencyKey,
    request.businessDate,
    request.reason,
    request.payload.parameterFamily,
    request.payload.definition.id,
    request.payload.definition.expectedVersion,
    request.payload.profileAdoptionId ?? '',
    request.payload.engineManifestRevisionId ?? '',
    request.payload.parameters.method,
    request.payload.parameters.minimumUnit.value,
    request.payload.parameters.minimumUnit.uomId,
    request.payload.parameters.weightDefinitionRevision.id,
    String(request.payload.parameters.weightDefinitionRevision.expectedVersion),
    request.payload.parameters.remainder,
    request.payload.parameters.orderTieBreak,
    request.payload.scope.legalEntityIds.join(','),
  ];
  return createHash('sha256').update(parts.join('\u0000'), 'utf8').digest('hex');
}

/** Increment a canonical positive decimal integer string by one. */
export function incrementDecimal(value: string): string {
  const chars: string[] = [];
  let carry = 1;
  let index = value.length - 1;
  while (index >= 0) {
    const digit = Number(value.charAt(index));
    const sum = digit + carry;
    chars.push(String(sum % 10));
    carry = sum >= 10 ? 1 : 0;
    index -= 1;
  }
  if (carry === 1) {
    chars.push('1');
  }
  return chars.reverse().join('');
}

/** `yyyy-MM-ddTHH:mm:ss.ffffffZ` — microsecond precision, as required by the schema. */
export function formatMicroseconds(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, 19)}.${iso.slice(20, 23)}000Z`;
}

/* ------------------------------------------------------------------ *
 * Service: applyCreateDraft
 * ------------------------------------------------------------------ */

export async function applyCreateDraft(
  request: CreateDraftRequest,
  ctx: HandlerContext,
): Promise<CreateDraftResponse> {
  const requestFingerprint = fingerprintOf(request);

  const existing = await ctx.store.findCommand(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== requestFingerprint) {
      throw new RuleCommandError(
        'E_IDEMPOTENCY_CONFLICT',
        `idempotencyKey "${request.idempotencyKey}" was already used with a different request body`,
        '$.idempotencyKey',
      );
    }
    return {
      ...existing.response,
      receipt: {
        ...existing.response.receipt,
        replayed: true,
        affectedObjects: existing.response.receipt.affectedObjects.map((object) => ({
          ...object,
          revisionRef: { ...object.revisionRef },
        })),
      },
    };
  }

  const definition = request.payload.definition;
  const parameters = request.payload.parameters;

  const control = await ctx.store.getControl(definition.id);
  if (control !== undefined && control.version !== definition.expectedVersion) {
    throw new RuleCommandError(
      'E_VERSION_CONFLICT',
      `definition ${definition.id} is at version ${control.version} but the request expected ${definition.expectedVersion}`,
      '$.payload.definition.expectedVersion',
    );
  }

  const committedVersion = incrementDecimal(definition.expectedVersion);
  if (exceedsBigintRange(committedVersion)) {
    throw new RuleCommandError(
      'E_VERSION_CONFLICT',
      `definition ${definition.id} version space exhausted at ${definition.expectedVersion}`,
      '$.payload.definition.expectedVersion',
    );
  }

  const completedAt = formatMicroseconds(ctx.now());
  const receiptId = ctx.newId();
  const ruleRevisionId = ctx.newId();
  const controlId = control !== undefined ? control.controlId : ctx.newId();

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
          objectId: controlId,
          revisionRef: { kind: 'cas', committedVersion },
        },
      ],
    },
    result: { ruleRevisionId, ruleVersion: committedVersion },
  };

  await ctx.store.saveControl({ controlId, definitionId: definition.id, version: committedVersion });
  await ctx.store.saveRuleRevision({
    ruleRevisionId,
    definitionId: definition.id,
    ruleVersion: committedVersion,
    businessDate: request.businessDate,
    reason: request.reason,
    method: parameters.method,
    remainder: parameters.remainder,
    orderTieBreak: parameters.orderTieBreak,
    createdAt: completedAt,
  });
  await ctx.store.saveCommand({
    idempotencyKey: request.idempotencyKey,
    fingerprint: requestFingerprint,
    response,
  });

  return response;
}

/* ------------------------------------------------------------------ *
 * Handler entry point
 * ------------------------------------------------------------------ */

export async function handleCreateSharedAllocationDraft(
  input: unknown,
  ctx: HandlerContext,
): Promise<CreateDraftResponse> {
  const request = parseCreateDraftRequest(input);
  return applyCreateDraft(request, ctx);
}

export default handleCreateSharedAllocationDraft;
