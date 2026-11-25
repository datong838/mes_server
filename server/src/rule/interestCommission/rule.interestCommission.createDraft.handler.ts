import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.interestCommission.createDraft' as const;
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;

const BIGINT_MAX = BigInt('9223372036854775807');
const BIGINT_ONE = BigInt(1);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const BIGINT_STRING_PATTERN = /^[1-9][0-9]{0,18}$/;
const RATE_PATTERN = /^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,6})?$/;
const AMOUNT_PATTERN = /^-?(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,6})?$/;

/* ------------------------------------------------------------------ *
 * frozen contract shapes
 * ------------------------------------------------------------------ */

export type CreateDraftErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'NOT_FOUND'
  | 'INTERNAL';

export interface CreateDraftError {
  code: CreateDraftErrorCode;
  message: string;
  details?: string[];
}

export interface RevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export type AffectedObjectType = 'business_rule_revision' | 'rule_revision_control';

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: RevisionRef;
}

export interface Receipt {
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
  receipt: Receipt;
  result: CreateDraftResult;
}

export type CreateDraftOutcome =
  | { ok: true; response: CreateDraftResponse }
  | { ok: false; error: CreateDraftError };

/* ------------------------------------------------------------------ *
 * normalised command
 * ------------------------------------------------------------------ */

export interface CommissionTier {
  fromAmount: string;
  toAmount: string | null;
  rate: string | null;
}

export interface NormalizedInterestParameters {
  calculationKind: 'interest';
  dayBasis: '360' | '365' | 'actual_year';
  annualRate: string;
  graceDays: number;
  settlementDayIncluded: boolean;
  roundingPolicyRevisionId: string;
  roundingPolicyExpectedVersion: number;
}

export interface NormalizedCommissionParameters {
  calculationKind: 'commission';
  basis: 'contract' | 'shipment' | 'collection';
  tiers: CommissionTier[];
}

export type NormalizedParameters =
  | NormalizedInterestParameters
  | NormalizedCommissionParameters;

export interface NormalizedCommand {
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  ruleId: string;
  expectedVersion: string;
  parameterFamily: 'interestCommission';
  parameters: NormalizedParameters;
}

/* ------------------------------------------------------------------ *
 * validation (handler layer: input validation)
 * ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function isPositiveBigintString(value: unknown): value is string {
  if (typeof value !== 'string' || !BIGINT_STRING_PATTERN.test(value)) {
    return false;
  }
  return BigInt(value) <= BIGINT_MAX;
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    return false;
  }
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (Number.isNaN(timestamp)) {
    return false;
  }
  return new Date(timestamp).toISOString().slice(0, 10) === value;
}

function rejectUnknownKeys(
  input: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: string[],
): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      issues.push(`${path}.${key}: unknown property (additionalProperties=false)`);
    }
  }
}

const TOP_LEVEL_KEYS = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'] as const;
const PAYLOAD_KEYS = [
  'parameterFamily',
  'definition',
  'profileAdoptionId',
  'engineManifestRevisionId',
  'parameters',
] as const;

export type ValidationOutcome =
  | { ok: true; value: NormalizedCommand }
  | { ok: false; issues: string[] };

export function validateCreateDraftRequest(raw: unknown): ValidationOutcome {
  if (!isRecord(raw)) {
    return { ok: false, issues: ['$: request body must be a JSON object'] };
  }

  const issues: string[] = [];
  rejectUnknownKeys(raw, TOP_LEVEL_KEYS, '$', issues);

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    issues.push(`$.schemaVersion: must equal "${SCHEMA_VERSION}"`);
  }

  const rawIdempotencyKey = raw.idempotencyKey;
  const idempotencyKey =
    typeof rawIdempotencyKey === 'string' && rawIdempotencyKey.length >= 1 && rawIdempotencyKey.length <= 128
      ? rawIdempotencyKey
      : undefined;
  if (idempotencyKey === undefined) {
    issues.push('$.idempotencyKey: must be a string with 1..128 characters');
  }

  const rawBusinessDate = raw.businessDate;
  const businessDate = isIsoDate(rawBusinessDate) ? rawBusinessDate : undefined;
  if (businessDate === undefined) {
    issues.push('$.businessDate: must be a calendar date formatted YYYY-MM-DD');
  }

  const rawReason = raw.reason;
  const reason =
    typeof rawReason === 'string' && rawReason.length >= 1 && rawReason.length <= 2000 ? rawReason : undefined;
  if (reason === undefined) {
    issues.push('$.reason: must be a string with 1..2000 characters');
  }

  let definition: { ruleId: string; expectedVersion: string } | undefined;
  let parameters: NormalizedParameters | undefined;

  const payload = raw.payload;
  if (!isRecord(payload)) {
    issues.push('$.payload: must be an object');
  } else {
    rejectUnknownKeys(payload, PAYLOAD_KEYS, '$.payload', issues);
    if (payload.parameterFamily !== 'interestCommission') {
      issues.push('$.payload.parameterFamily: must equal "interestCommission"');
    }
    definition = validateDefinition(payload.definition, issues);
    if (payload.profileAdoptionId !== undefined && !isUuid(payload.profileAdoptionId)) {
      issues.push('$.payload.profileAdoptionId: must be a UUID string');
    }
    if (payload.engineManifestRevisionId !== undefined && !isUuid(payload.engineManifestRevisionId)) {
      issues.push('$.payload.engineManifestRevisionId: must be a UUID string');
    }
    parameters = validateParameters(payload.parameters, issues);
  }

  if (
    issues.length > 0 ||
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    definition === undefined ||
    parameters === undefined
  ) {
    return { ok: false, issues: issues.length > 0 ? issues : ['$: request body is incomplete'] };
  }

  return {
    ok: true,
    value: {
      idempotencyKey,
      businessDate,
      reason,
      ruleId: definition.ruleId,
      expectedVersion: definition.expectedVersion,
      parameterFamily: 'interestCommission',
      parameters,
    },
  };
}

function validateDefinition(
  input: unknown,
  issues: string[],
): { ruleId: string; expectedVersion: string } | undefined {
  const path = '$.payload.definition';
  if (!isRecord(input)) {
    issues.push(`${path}: must be an object`);
    return undefined;
  }
  rejectUnknownKeys(input, ['id', 'expectedVersion'], path, issues);

  const id = input.id;
  if (!isUuid(id)) {
    issues.push(`${path}.id: must be a UUID string`);
    return undefined;
  }

  const expectedVersion = input.expectedVersion;
  if (!isPositiveBigintString(expectedVersion)) {
    issues.push(`${path}.expectedVersion: must be a positive BIGINT decimal string (1..9223372036854775807)`);
    return undefined;
  }

  return { ruleId: id, expectedVersion };
}

function validateParameters(input: unknown, issues: string[]): NormalizedParameters | undefined {
  const path = '$.payload.parameters';
  if (!isRecord(input)) {
    issues.push(`${path}: must be an object`);
    return undefined;
  }
  rejectUnknownKeys(input, ['calculationKind', 'interest', 'commission'], path, issues);

  const kind = input.calculationKind;
  if (kind === 'interest') {
    if (input.commission !== undefined) {
      issues.push(`${path}.commission: must be absent when calculationKind is "interest"`);
    }
    return validateInterest(input.interest, issues);
  }
  if (kind === 'commission') {
    if (input.interest !== undefined) {
      issues.push(`${path}.interest: must be absent when calculationKind is "commission"`);
    }
    return validateCommission(input.commission, issues);
  }

  issues.push(`${path}.calculationKind: must be one of "interest","commission"`);
  return undefined;
}

function validateInterest(input: unknown, issues: string[]): NormalizedInterestParameters | undefined {
  const path = '$.payload.parameters.interest';
  if (!isRecord(input)) {
    issues.push(`${path}: must be an object`);
    return undefined;
  }
  rejectUnknownKeys(
    input,
    ['dayBasis', 'annualRate', 'graceDays', 'settlementDayIncluded', 'roundingPolicyRevision'],
    path,
    issues,
  );

  const dayBasis = input.dayBasis;
  if (dayBasis !== '360' && dayBasis !== '365' && dayBasis !== 'actual_year') {
    issues.push(`${path}.dayBasis: must be one of "360","365","actual_year"`);
    return undefined;
  }

  const annualRate = input.annualRate;
  if (typeof annualRate !== 'string' || !RATE_PATTERN.test(annualRate)) {
    issues.push(`${path}.annualRate: must be a decimal string matching numeric(12,6)`);
    return undefined;
  }

  const graceDays = input.graceDays;
  if (typeof graceDays !== 'number' || !Number.isInteger(graceDays) || graceDays < 0) {
    issues.push(`${path}.graceDays: must be an integer greater than or equal to 0`);
    return undefined;
  }

  const settlementDayIncluded = input.settlementDayIncluded;
  if (typeof settlementDayIncluded !== 'boolean') {
    issues.push(`${path}.settlementDayIncluded: must be a boolean`);
    return undefined;
  }

  const rounding = input.roundingPolicyRevision;
  if (!isRecord(rounding)) {
    issues.push(`${path}.roundingPolicyRevision: must be an object`);
    return undefined;
  }
  rejectUnknownKeys(rounding, ['id', 'expectedVersion'], `${path}.roundingPolicyRevision`, issues);

  const roundingId = rounding.id;
  if (!isUuid(roundingId)) {
    issues.push(`${path}.roundingPolicyRevision.id: must be a UUID string`);
    return undefined;
  }

  const roundingVersion = rounding.expectedVersion;
  if (typeof roundingVersion !== 'number' || !Number.isInteger(roundingVersion) || roundingVersion < 1) {
    issues.push(`${path}.roundingPolicyRevision.expectedVersion: must be an integer greater than or equal to 1`);
    return undefined;
  }

  return {
    calculationKind: 'interest',
    dayBasis,
    annualRate,
    graceDays,
    settlementDayIncluded,
    roundingPolicyRevisionId: roundingId,
    roundingPolicyExpectedVersion: roundingVersion,
  };
}

function validateCommission(input: unknown, issues: string[]): NormalizedCommissionParameters | undefined {
  const path = '$.payload.parameters.commission';
  if (!isRecord(input)) {
    issues.push(`${path}: must be an object`);
    return undefined;
  }
  rejectUnknownKeys(input, ['basis', 'tiers'], path, issues);

  const basis = input.basis;
  if (basis !== 'contract' && basis !== 'shipment' && basis !== 'collection') {
    issues.push(`${path}.basis: must be one of "contract","shipment","collection"`);
    return undefined;
  }

  const tiers = input.tiers;
  if (!Array.isArray(tiers)) {
    issues.push(`${path}.tiers: must be an array`);
    return undefined;
  }
  if (tiers.length < 1 || tiers.length > 500) {
    issues.push(`${path}.tiers: must contain between 1 and 500 items`);
    return undefined;
  }

  const parsed: CommissionTier[] = [];
  for (let index = 0; index < tiers.length; index += 1) {
    const tierPath = `${path}.tiers[${index}]`;
    const tier = tiers[index] as unknown;
    if (!isRecord(tier)) {
      issues.push(`${tierPath}: must be an object`);
      return undefined;
    }
    rejectUnknownKeys(tier, ['fromAmount', 'toAmount', 'rate'], tierPath, issues);

    const fromAmount = tier.fromAmount;
    if (typeof fromAmount !== 'string' || !AMOUNT_PATTERN.test(fromAmount)) {
      issues.push(`${tierPath}.fromAmount: must be a decimal string`);
      return undefined;
    }

    let toAmount: string | null = null;
    if (tier.toAmount !== undefined) {
      const value = tier.toAmount;
      if (typeof value !== 'string' || !AMOUNT_PATTERN.test(value)) {
        issues.push(`${tierPath}.toAmount: must be a decimal string`);
        return undefined;
      }
      toAmount = value;
    }

    let rate: string | null = null;
    if (tier.rate !== undefined) {
      const value = tier.rate;
      if (typeof value !== 'string' || !RATE_PATTERN.test(value)) {
        issues.push(`${tierPath}.rate: must be a decimal string matching numeric(12,6)`);
        return undefined;
      }
      rate = value;
    }

    parsed.push({ fromAmount, toAmount, rate });
  }

  return { calculationKind: 'commission', basis, tiers: parsed };
}

/* ------------------------------------------------------------------ *
 * repo layer (data access)
 * ------------------------------------------------------------------ */

export interface RuleControlRecord {
  ruleId: string;
  controlObjectId: string;
  version: string;
}

export interface StoredDraft {
  idempotencyKey: string;
  fingerprint: string;
  ruleId: string;
  ruleRevisionId: string;
  ruleVersion: string;
  receipt: Receipt;
  result: CreateDraftResult;
}

export interface CreateDraftRepo {
  findDraftByIdempotencyKey(idempotencyKey: string): Promise<StoredDraft | undefined>;
  getRuleControl(ruleId: string): Promise<RuleControlRecord | undefined>;
  commitDraft(record: StoredDraft, expectedVersion: string): Promise<void>;
}

export class CasConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CasConflictError';
  }
}

function cloneDraft(draft: StoredDraft): StoredDraft {
  return {
    idempotencyKey: draft.idempotencyKey,
    fingerprint: draft.fingerprint,
    ruleId: draft.ruleId,
    ruleRevisionId: draft.ruleRevisionId,
    ruleVersion: draft.ruleVersion,
    receipt: {
      ...draft.receipt,
      affectedObjects: draft.receipt.affectedObjects.map((item) => ({
        objectType: item.objectType,
        objectId: item.objectId,
        revisionRef: { ...item.revisionRef },
      })),
    },
    result: { ...draft.result },
  };
}

export class InMemoryCreateDraftRepo implements CreateDraftRepo {
  private readonly controls = new Map<string, RuleControlRecord>();
  private readonly drafts = new Map<string, StoredDraft>();

  constructor(seedControls: readonly RuleControlRecord[] = []) {
    for (const control of seedControls) {
      this.controls.set(control.ruleId, { ...control });
    }
  }

  seedControl(ruleId: string, controlObjectId: string, version: string): void {
    this.controls.set(ruleId, { ruleId, controlObjectId, version });
  }

  async findDraftByIdempotencyKey(idempotencyKey: string): Promise<StoredDraft | undefined> {
    const found = this.drafts.get(idempotencyKey);
    return found === undefined ? undefined : cloneDraft(found);
  }

  async getRuleControl(ruleId: string): Promise<RuleControlRecord | undefined> {
    const control = this.controls.get(ruleId);
    return control === undefined ? undefined : { ...control };
  }

  async commitDraft(record: StoredDraft, expectedVersion: string): Promise<void> {
    const control = this.controls.get(record.ruleId);
    if (control === undefined) {
      throw new CasConflictError(`rule ${record.ruleId} has no revision control record`);
    }
    if (control.version !== expectedVersion) {
      throw new CasConflictError(
        `rule ${record.ruleId} moved from version ${expectedVersion} to ${control.version}`,
      );
    }
    control.version = record.ruleVersion;
    this.drafts.set(record.idempotencyKey, cloneDraft(record));
  }
}

/* ------------------------------------------------------------------ *
 * service helpers
 * ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === undefined) {
    return 'null';
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  const body = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',');
  return `{${body}}`;
}

function fingerprintRequest(raw: Record<string, unknown>): string {
  return createHash('sha256').update(stableStringify(raw)).digest('hex');
}

function formatCompletedAt(date: Date): string {
  const iso = date.toISOString();
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{3})Z$/.exec(iso);
  if (match === null) {
    throw new Error(`unexpected ISO timestamp: ${iso}`);
  }
  const seconds = match[1] ?? '';
  const millis = match[2] ?? '';
  return `${seconds}.${millis}000Z`;
}

function toResponse(record: StoredDraft, replayed: boolean): CreateDraftResponse {
  return {
    status: 'completed',
    receipt: {
      receiptId: record.receipt.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: record.receipt.idempotencyKey,
      completedAt: record.receipt.completedAt,
      resultKind: 'native_rule_authored',
      replayed,
      affectedObjects: record.receipt.affectedObjects.map((item) => ({
        objectType: item.objectType,
        objectId: item.objectId,
        revisionRef: { ...item.revisionRef },
      })),
    },
    result: { ...record.result },
  };
}

/* ------------------------------------------------------------------ *
 * handler layer (validation + orchestration)
 * ------------------------------------------------------------------ */

export interface CreateDraftHandlerDeps {
  repo: CreateDraftRepo;
  clock?: () => Date;
  newId?: () => string;
}

export type CreateDraftHandler = (rawInput: unknown) => Promise<CreateDraftOutcome>;

export function createInterestCommissionDraftHandler(deps: CreateDraftHandlerDeps): CreateDraftHandler {
  const { repo } = deps;
  const clock = deps.clock ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function handle(rawInput: unknown): Promise<CreateDraftOutcome> {
    const validation = validateCreateDraftRequest(rawInput);
    if (!validation.ok) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'request body violates rule.interestCommission.createDraft.request.schema.json',
          details: validation.issues,
        },
      };
    }

    const command = validation.value;
    const raw = rawInput as Record<string, unknown>;
    const fingerprint = fingerprintRequest(raw);

    const existing = await repo.findDraftByIdempotencyKey(command.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: `idempotencyKey "${command.idempotencyKey}" was already committed with a different request body`,
          },
        };
      }
      return { ok: true, response: toResponse(existing, true) };
    }

    const control = await repo.getRuleControl(command.ruleId);
    if (control === undefined) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `rule ${command.ruleId} has no rule_revision_control record`,
        },
      };
    }

    if (control.version !== command.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `rule ${command.ruleId} expected version ${command.expectedVersion} but current version is ${control.version}`,
        },
      };
    }

    if (BigInt(control.version) >= BIGINT_MAX) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: `rule ${command.ruleId} revision control version space is exhausted`,
        },
      };
    }

    const nextVersion = (BigInt(control.version) + BIGINT_ONE).toString();
    const ruleRevisionId = newId();
    const receiptId = newId();
    const completedAt = formatCompletedAt(clock());

    const record: StoredDraft = {
      idempotencyKey: command.idempotencyKey,
      fingerprint,
      ruleId: command.ruleId,
      ruleRevisionId,
      ruleVersion: nextVersion,
      receipt: {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: command.idempotencyKey,
        completedAt,
        resultKind: 'native_rule_authored',
        replayed: false,
        affectedObjects: [
          {
            objectType: 'business_rule_revision',
            objectId: ruleRevisionId,
            revisionRef: { kind: 'cas', committedVersion: '1' },
          },
          {
            objectType: 'rule_revision_control',
            objectId: control.controlObjectId,
            revisionRef: { kind: 'cas', committedVersion: nextVersion },
          },
        ],
      },
      result: { ruleRevisionId, ruleVersion: nextVersion },
    };

    try {
      await repo.commitDraft(record, command.expectedVersion);
    } catch (error) {
      if (error instanceof CasConflictError) {
        return { ok: false, error: { code: 'VERSION_CONFLICT', message: error.message } };
      }
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: error instanceof Error ? error.message : 'unexpected repository failure',
        },
      };
    }

    return { ok: true, response: toResponse(record, false) };
  };
}
