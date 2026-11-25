import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.moldLife.createDraft' as const;
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;

export type LifeMeasure = 'tonnage' | 'cycles' | 'both';
export type UsageSource = 'accepted_output' | 'all_processed';

export interface ReuseQualificationRevisionRef {
  id: string;
  expectedVersion: number;
}

export interface MoldLifeParameters {
  lifeMeasure: LifeMeasure;
  maximumMassKg?: string;
  maximumCycles?: number;
  guaranteeDays: number;
  feeAmount: string;
  currencyCode: string;
  usageSource: UsageSource;
  reuseQualificationRevision: ReuseQualificationRevisionRef;
}

export interface CreateDraftCommand {
  schemaVersion: 'u21-native-rule-authoring.2';
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    parameterFamily: 'moldLife';
    definition: { id: string; expectedVersion: string };
    profileAdoptionId?: string;
    engineManifestRevisionId?: string;
    parameters: MoldLifeParameters;
  };
}

export interface AffectedObject {
  objectType: 'business_rule_revision' | 'rule_revision_control';
  objectId: string;
  revisionRef: { kind: 'cas'; committedVersion: string };
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: {
    receiptId: string;
    commandCode: 'rule.moldLife.createDraft';
    idempotencyKey: string;
    completedAt: string;
    resultKind: 'native_rule_authored';
    replayed: boolean;
    affectedObjects: [AffectedObject, AffectedObject];
  };
  result: {
    ruleRevisionId: string;
    ruleVersion: string;
  };
}

export class RuleError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'RuleError';
    this.code = code;
    this.details = details;
  }
}

type JsonRecord = Record<string, unknown>;

const MAX_BIGINT = 9223372036854775807n;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, path: string): JsonRecord {
  if (!isRecord(value)) {
    throw new RuleError('VALIDATION_ERROR', path + ' must be an object', { path });
  }
  return value;
}

function assertKnownKeys(value: JsonRecord, allowed: readonly string[], path: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      throw new RuleError('VALIDATION_ERROR', path + '.' + key + ' is not allowed', { path: path + '.' + key });
    }
  }
}

function readRequiredString(record: JsonRecord, key: string, path: string): string {
  const value = record[key];
  if (typeof value !== 'string') {
    throw new RuleError('VALIDATION_ERROR', path + ' must be a string', { path });
  }
  return value;
}

function readOptionalString(record: JsonRecord, key: string, path: string): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new RuleError('VALIDATION_ERROR', path + ' must be a string when provided', { path });
  }
  return value;
}

function readRequiredInteger(record: JsonRecord, key: string, path: string, min: number): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new RuleError('VALIDATION_ERROR', path + ' must be an integer >= ' + String(min), { path });
  }
  return value;
}

function readOptionalInteger(record: JsonRecord, key: string, path: string, min: number): number | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new RuleError('VALIDATION_ERROR', path + ' must be an integer >= ' + String(min) + ' when provided', { path });
  }
  return value;
}

function readEnum<T extends string>(record: JsonRecord, key: string, path: string, values: readonly T[]): T {
  const value = readRequiredString(record, key, path);
  if (!(values as readonly string[]).includes(value)) {
    throw new RuleError('VALIDATION_ERROR', path + ' must be one of ' + values.join(', '), { path });
  }
  return value as T;
}

function isAsciiDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isHexCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isDigitsString(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    if (!isAsciiDigitCode(value.charCodeAt(i))) {
      return false;
    }
  }
  return true;
}

function isUuid(value: string): boolean {
  const parts = value.split('-');
  if (parts.length !== 5) {
    return false;
  }
  const lengths = [8, 4, 4, 4, 12];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    if (part.length !== lengths[i]) {
      return false;
    }
    for (let j = 0; j < part.length; j += 1) {
      if (!isHexCode(part.charCodeAt(j))) {
        return false;
      }
    }
  }
  return true;
}

function assertUuid(value: string, path: string): void {
  if (!isUuid(value)) {
    throw new RuleError('VALIDATION_ERROR', path + ' must be a uuid', { path });
  }
}

function readUuid(record: JsonRecord, key: string, path: string): string {
  const value = readRequiredString(record, key, path);
  assertUuid(value, path);
  return value;
}

function readOptionalUuid(record: JsonRecord, key: string, path: string): string | undefined {
  const value = readOptionalString(record, key, path);
  if (value !== undefined) {
    assertUuid(value, path);
  }
  return value;
}

function isPositiveBigintString(value: string): boolean {
  if (value.length === 0 || value[0] === '0') {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    if (!isAsciiDigitCode(value.charCodeAt(i))) {
      return false;
    }
  }
  try {
    return BigInt(value) <= MAX_BIGINT;
  } catch {
    return false;
  }
}

function isValidBusinessDate(value: string): boolean {
  const parts = value.split('-');
  if (parts.length !== 3) {
    return false;
  }
  const yearPart = parts[0] ?? '';
  const monthPart = parts[1] ?? '';
  const dayPart = parts[2] ?? '';
  if (yearPart.length !== 4 || monthPart.length !== 2 || dayPart.length !== 2) {
    return false;
  }
  if (!isDigitsString(yearPart) || !isDigitsString(monthPart) || !isDigitsString(dayPart)) {
    return false;
  }
  const year = Number(yearPart);
  const month = Number(monthPart);
  const day = Number(dayPart);
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isDecimalString(value: string, maxIntegerDigits: number, maxFractionDigits: number): boolean {
  const parts = value.split('.');
  if (parts.length > 2) {
    return false;
  }
  const integerPart = parts[0] ?? '';
  const fractionPart = parts.length === 2 ? parts[1] ?? '' : undefined;
  if (integerPart.length === 0 || integerPart.length > maxIntegerDigits) {
    return false;
  }
  if (!isDigitsString(integerPart)) {
    return false;
  }
  if (integerPart.length > 1 && integerPart[0] === '0') {
    return false;
  }
  if (fractionPart !== undefined) {
    if (fractionPart.length === 0 || fractionPart.length > maxFractionDigits) {
      return false;
    }
    if (!isDigitsString(fractionPart)) {
      return false;
    }
  }
  return true;
}

function isCurrencyCode(value: string): boolean {
  if (value.length !== 3) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 65 || code > 90) {
      return false;
    }
  }
  return true;
}

function validateCreateDraft(input: unknown): CreateDraftCommand {
  const root = asRecord(input, '$');
  assertKnownKeys(root, ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'], '$');

  const schemaVersion = readRequiredString(root, 'schemaVersion', '$.schemaVersion');
  if (schemaVersion !== SCHEMA_VERSION) {
    throw new RuleError('VALIDATION_ERROR', '$.schemaVersion must equal ' + SCHEMA_VERSION, { path: '$.schemaVersion' });
  }

  const idempotencyKey = readRequiredString(root, 'idempotencyKey', '$.idempotencyKey');
  if (idempotencyKey.length < 1 || idempotencyKey.length > 128) {
    throw new RuleError('VALIDATION_ERROR', '$.idempotencyKey length must be between 1 and 128', { path: '$.idempotencyKey' });
  }

  const businessDate = readRequiredString(root, 'businessDate', '$.businessDate');
  if (!isValidBusinessDate(businessDate)) {
    throw new RuleError('VALIDATION_ERROR', '$.businessDate must be a valid YYYY-MM-DD date', { path: '$.businessDate' });
  }

  const reason = readRequiredString(root, 'reason', '$.reason');
  if (reason.length < 1 || reason.length > 2000) {
    throw new RuleError('VALIDATION_ERROR', '$.reason length must be between 1 and 2000', { path: '$.reason' });
  }

  const payloadRaw = asRecord(root['payload'], '$.payload');
  assertKnownKeys(payloadRaw, ['parameterFamily', 'definition', 'profileAdoptionId', 'engineManifestRevisionId', 'parameters'], '$.payload');

  const parameterFamily = readRequiredString(payloadRaw, 'parameterFamily', '$.payload.parameterFamily');
  if (parameterFamily !== 'moldLife') {
    throw new RuleError('VALIDATION_ERROR', '$.payload.parameterFamily must equal moldLife', { path: '$.payload.parameterFamily' });
  }

  const definitionRaw = asRecord(payloadRaw['definition'], '$.payload.definition');
  assertKnownKeys(definitionRaw, ['id', 'expectedVersion'], '$.payload.definition');
  const definitionId = readUuid(definitionRaw, 'id', '$.payload.definition.id');
  const expectedVersion = readRequiredString(definitionRaw, 'expectedVersion', '$.payload.definition.expectedVersion');
  if (!isPositiveBigintString(expectedVersion)) {
    throw new RuleError('VALIDATION_ERROR', '$.payload.definition.expectedVersion must be a positive bigint decimal string', { path: '$.payload.definition.expectedVersion' });
  }

  const profileAdoptionId = readOptionalUuid(payloadRaw, 'profileAdoptionId', '$.payload.profileAdoptionId');
  const engineManifestRevisionId = readOptionalUuid(payloadRaw, 'engineManifestRevisionId', '$.payload.engineManifestRevisionId');

  const parametersRaw = asRecord(payloadRaw['parameters'], '$.payload.parameters');
  assertKnownKeys(parametersRaw, ['lifeMeasure', 'maximumMassKg', 'maximumCycles', 'guaranteeDays', 'feeAmount', 'currencyCode', 'usageSource', 'reuseQualificationRevision'], '$.payload.parameters');

  const lifeMeasure = readEnum(parametersRaw, 'lifeMeasure', '$.payload.parameters.lifeMeasure', ['tonnage', 'cycles', 'both'] as const);
  const maximumMassKg = readOptionalString(parametersRaw, 'maximumMassKg', '$.payload.parameters.maximumMassKg');
  const maximumCycles = readOptionalInteger(parametersRaw, 'maximumCycles', '$.payload.parameters.maximumCycles', 0);

  if (lifeMeasure === 'tonnage' || lifeMeasure === 'both') {
    if (maximumMassKg === undefined) {
      throw new RuleError('VALIDATION_ERROR', '$.payload.parameters.maximumMassKg is required for lifeMeasure ' + lifeMeasure, { path: '$.payload.parameters.maximumMassKg' });
    }
  } else if (maximumMassKg !== undefined) {
    throw new RuleError('VALIDATION_ERROR', '$.payload.parameters.maximumMassKg is not allowed for lifeMeasure cycles', { path: '$.payload.parameters.maximumMassKg' });
  }

  if (maximumMassKg !== undefined && !isDecimalString(maximumMassKg, 14, 6)) {
    throw new RuleError('VALIDATION_ERROR', '$.payload.parameters.maximumMassKg must be a non-negative decimal with at most 6 fraction digits', { path: '$.payload.parameters.maximumMassKg' });
  }

  if (lifeMeasure === 'cycles' || lifeMeasure === 'both') {
    if (maximumCycles === undefined) {
      throw new RuleError('VALIDATION_ERROR', '$.payload.parameters.maximumCycles is required for lifeMeasure ' + lifeMeasure, { path: '$.payload.parameters.maximumCycles' });
    }
  } else if (maximumCycles !== undefined) {
    throw new RuleError('VALIDATION_ERROR', '$.payload.parameters.maximumCycles is not allowed for lifeMeasure tonnage', { path: '$.payload.parameters.maximumCycles' });
  }

  const guaranteeDays = readRequiredInteger(parametersRaw, 'guaranteeDays', '$.payload.parameters.guaranteeDays', 0);
  const feeAmount = readRequiredString(parametersRaw, 'feeAmount', '$.payload.parameters.feeAmount');
  if (!isDecimalString(feeAmount, 16, 4)) {
    throw new RuleError('VALIDATION_ERROR', '$.payload.parameters.feeAmount must be a non-negative decimal with at most 4 fraction digits', { path: '$.payload.parameters.feeAmount' });
  }

  const currencyCode = readRequiredString(parametersRaw, 'currencyCode', '$.payload.parameters.currencyCode');
  if (!isCurrencyCode(currencyCode)) {
    throw new RuleError('VALIDATION_ERROR', '$.payload.parameters.currencyCode must be a 3-letter uppercase currency code', { path: '$.payload.parameters.currencyCode' });
  }

  const usageSource = readEnum(parametersRaw, 'usageSource', '$.payload.parameters.usageSource', ['accepted_output', 'all_processed'] as const);

  const reuseRaw = asRecord(parametersRaw['reuseQualificationRevision'], '$.payload.parameters.reuseQualificationRevision');
  assertKnownKeys(reuseRaw, ['id', 'expectedVersion'], '$.payload.parameters.reuseQualificationRevision');
  const reuseId = readUuid(reuseRaw, 'id', '$.payload.parameters.reuseQualificationRevision.id');
  const reuseVersion = readRequiredInteger(reuseRaw, 'expectedVersion', '$.payload.parameters.reuseQualificationRevision.expectedVersion', 1);

  const parameters: MoldLifeParameters = {
    lifeMeasure,
    guaranteeDays,
    feeAmount,
    currencyCode,
    usageSource,
    reuseQualificationRevision: { id: reuseId, expectedVersion: reuseVersion }
  };
  if (maximumMassKg !== undefined) {
    parameters.maximumMassKg = maximumMassKg;
  }
  if (maximumCycles !== undefined) {
    parameters.maximumCycles = maximumCycles;
  }

  const payload: CreateDraftCommand['payload'] = {
    parameterFamily: 'moldLife',
    definition: { id: definitionId, expectedVersion },
    parameters
  };
  if (profileAdoptionId !== undefined) {
    payload.profileAdoptionId = profileAdoptionId;
  }
  if (engineManifestRevisionId !== undefined) {
    payload.engineManifestRevisionId = engineManifestRevisionId;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload
  };
}

interface StoredCommand {
  fingerprint: string;
  response: CreateDraftResponse;
}

const store = new Map<string, StoredCommand>();

export function __resetCreateDraftStore(): void {
  store.clear();
}

function nowMicrosecondIso(): string {
  const iso = new Date().toISOString();
  return iso.slice(0, -1) + '000Z';
}

function buildResponse(command: CreateDraftCommand, replayed: boolean): CreateDraftResponse {
  const ruleRevisionId = randomUUID();
  const ruleVersion = '1';
  const affectedObjects: [AffectedObject, AffectedObject] = [
    {
      objectType: 'business_rule_revision',
      objectId: command.payload.definition.id,
      revisionRef: { kind: 'cas', committedVersion: command.payload.definition.expectedVersion }
    },
    {
      objectType: 'rule_revision_control',
      objectId: ruleRevisionId,
      revisionRef: { kind: 'cas', committedVersion: ruleVersion }
    }
  ];
  return {
    status: 'completed',
    receipt: {
      receiptId: randomUUID(),
      commandCode: COMMAND_CODE,
      idempotencyKey: command.idempotencyKey,
      completedAt: nowMicrosecondIso(),
      resultKind: 'native_rule_authored',
      replayed,
      affectedObjects
    },
    result: { ruleRevisionId, ruleVersion }
  };
}

function withReplayed(response: CreateDraftResponse, replayed: boolean): CreateDraftResponse {
  const first = response.receipt.affectedObjects[0];
  const second = response.receipt.affectedObjects[1];
  const affectedObjects: [AffectedObject, AffectedObject] = [
    { ...first, revisionRef: { ...first.revisionRef } },
    { ...second, revisionRef: { ...second.revisionRef } }
  ];
  return {
    ...response,
    receipt: { ...response.receipt, replayed, affectedObjects },
    result: { ...response.result }
  };
}

export async function createDraft(input: unknown): Promise<CreateDraftResponse> {
  const command = validateCreateDraft(input);
  const fingerprint = JSON.stringify(command);
  const existing = store.get(command.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new RuleError('IDEMPOTENCY_CONFLICT', 'idempotencyKey was already used with a different command', { idempotencyKey: command.idempotencyKey });
    }
    return withReplayed(existing.response, true);
  }
  const response = buildResponse(command, false);
  store.set(command.idempotencyKey, { fingerprint, response });
  return withReplayed(response, false);
}

export const createDraftHandler = createDraft;
export const handler = createDraft;
export default createDraft;
