import { randomUUID } from 'node:crypto';

export type ValueType = 'numeric' | 'text' | 'boolean' | 'enum';
export type ScopeKind = 'spec' | 'route_step' | 'equipment' | 'mold' | 'quality';

export interface UomRef {
  id: string;
  expectedVersion: number;
}

export interface EngineeringParameterDraftPayload {
  code: string;
  valueType: ValueType;
  uom?: UomRef;
  scopeKind: ScopeKind;
  required: boolean;
  allowedValues?: string[];
  validationPolicyRevisionId: string;
  sourcePolicyRevisionId: string;
}

export interface CreateDraftRequest {
  schemaVersion: 'u21-core.1';
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef?: string;
  dependencySnapshotId?: string;
  payload: EngineeringParameterDraftPayload;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface CommandReceipt {
  receiptId: string;
  commandCode: 'dictionary.engineeringParameter.createDraft';
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CommandReceipt;
  result: {
    draftId: string;
    draftVersion: number;
  };
}

export type CommandErrorCode = 'INVALID_ARGUMENT' | 'IDEMPOTENCY_CONFLICT' | 'UOM_VERSION_CONFLICT';

export class CommandError extends Error {
  public readonly code: CommandErrorCode;
  public readonly details?: Record<string, unknown>;

  public constructor(code: CommandErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.details = details;
  }
}

export interface StoredCommandRecord {
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface EngineeringParameterRepository {
  findCommand(idempotencyKey: string): StoredCommandRecord | undefined;
  saveCommand(idempotencyKey: string, record: StoredCommandRecord): void;
  getUomVersion(uomId: string): number | undefined;
  createDraft(): { draftId: string; draftVersion: number };
}

export class InMemoryEngineeringParameterRepository implements EngineeringParameterRepository {
  private readonly commands = new Map<string, StoredCommandRecord>();
  private readonly uomVersions = new Map<string, number>();
  private readonly drafts = new Map<string, number>();

  public registerUom(uomId: string, version: number): void {
    if (!isUuid(uomId)) {
      invalid('uomId must be a UUID');
    }
    if (!Number.isInteger(version) || version < 1) {
      invalid('uom version must be a positive integer');
    }
    this.uomVersions.set(uomId, version);
  }

  public findCommand(idempotencyKey: string): StoredCommandRecord | undefined {
    return this.commands.get(idempotencyKey);
  }

  public saveCommand(idempotencyKey: string, record: StoredCommandRecord): void {
    this.commands.set(idempotencyKey, record);
  }

  public getUomVersion(uomId: string): number | undefined {
    return this.uomVersions.get(uomId);
  }

  public createDraft(): { draftId: string; draftVersion: number } {
    const draftId = randomUUID();
    const draftVersion = 1;
    this.drafts.set(draftId, draftVersion);
    return { draftId, draftVersion };
  }
}

const VALUE_TYPES: readonly ValueType[] = ['numeric', 'text', 'boolean', 'enum'];
const SCOPE_KINDS: readonly ScopeKind[] = ['spec', 'route_step', 'equipment', 'mold', 'quality'];
const TOP_LEVEL_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
];
const PAYLOAD_KEYS: readonly string[] = [
  'code',
  'valueType',
  'uom',
  'scopeKind',
  'required',
  'allowedValues',
  'validationPolicyRevisionId',
  'sourcePolicyRevisionId',
];
const UOM_KEYS: readonly string[] = ['id', 'expectedVersion'];

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CommandError('INVALID_ARGUMENT', message, details);
}

function isDigits(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) {
      return false;
    }
  }
  return true;
}

function isDateString(value: string): boolean {
  if (value.length !== 10) {
    return false;
  }
  if (value[4] !== '-' || value[7] !== '-') {
    return false;
  }
  const yearText = value.slice(0, 4);
  const monthText = value.slice(5, 7);
  const dayText = value.slice(8, 10);
  if (!isDigits(yearText) || !isDigits(monthText) || !isDigits(dayText)) {
    return false;
  }
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isUuid(value: string): boolean {
  if (value.length !== 36) {
    return false;
  }
  const dashPositions = [8, 13, 18, 23];
  for (const position of dashPositions) {
    if (value[position] !== '-') {
      return false;
    }
  }
  for (let index = 0; index < value.length; index += 1) {
    if (dashPositions.includes(index)) {
      continue;
    }
    const code = value.charCodeAt(index);
    const isDigit = code >= 48 && code <= 57;
    const isLowerHex = code >= 97 && code <= 102;
    const isUpperHex = code >= 65 && code <= 70;
    if (!isDigit && !isLowerHex && !isUpperHex) {
      return false;
    }
  }
  return true;
}

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalid(path + ' must be an object');
  }
  return value as Record<string, unknown>;
}

function assertNoUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      invalid(path + '.' + key + ' is not allowed');
    }
  }
}

function requireString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
): string {
  const value = obj[key];
  if (typeof value !== 'string') {
    invalid(path + ' must be a string');
  }
  if (value.length < minLength || value.length > maxLength) {
    invalid(path + ' length must be between ' + minLength + ' and ' + maxLength);
  }
  return value;
}

function optionalString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
): string | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    invalid(path + ' must be a string');
  }
  if (value.length < minLength || value.length > maxLength) {
    invalid(path + ' length must be between ' + minLength + ' and ' + maxLength);
  }
  return value;
}

function requireUuidString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): string {
  const value = requireString(obj, key, path, 1, 2000);
  if (!isUuid(value)) {
    invalid(path + ' must be a UUID');
  }
  return value;
}

function optionalUuidString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = optionalString(obj, key, path, 1, 2000);
  if (value !== undefined && !isUuid(value)) {
    invalid(path + ' must be a UUID');
  }
  return value;
}

function requireBoolean(obj: Record<string, unknown>, key: string, path: string): boolean {
  const value = obj[key];
  if (typeof value !== 'boolean') {
    invalid(path + ' must be a boolean');
  }
  return value;
}

function requireInteger(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  minimum: number,
): number {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum) {
    invalid(path + ' must be an integer greater than or equal to ' + minimum);
  }
  return value;
}

function requireEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  allowed: readonly T[],
): T {
  const value = obj[key];
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    invalid(path + ' must be one of ' + allowed.join(', '));
  }
  return value as T;
}

function validateUom(raw: unknown): UomRef {
  const obj = requireObject(raw, 'payload.uom');
  assertNoUnknownKeys(obj, UOM_KEYS, 'payload.uom');
  const id = requireUuidString(obj, 'id', 'payload.uom.id');
  const expectedVersion = requireInteger(obj, 'expectedVersion', 'payload.uom.expectedVersion', 1);
  return { id, expectedVersion };
}

function validatePayload(raw: unknown): EngineeringParameterDraftPayload {
  const obj = requireObject(raw, 'payload');
  assertNoUnknownKeys(obj, PAYLOAD_KEYS, 'payload');

  const code = requireString(obj, 'code', 'payload.code', 1, 2000);
  const valueType = requireEnum(obj, 'valueType', 'payload.valueType', VALUE_TYPES);
  const scopeKind = requireEnum(obj, 'scopeKind', 'payload.scopeKind', SCOPE_KINDS);
  const required = requireBoolean(obj, 'required', 'payload.required');
  const validationPolicyRevisionId = requireUuidString(
    obj,
    'validationPolicyRevisionId',
    'payload.validationPolicyRevisionId',
  );
  const sourcePolicyRevisionId = requireUuidString(
    obj,
    'sourcePolicyRevisionId',
    'payload.sourcePolicyRevisionId',
  );

  const uomRaw = obj['uom'];
  let uom: UomRef | undefined;
  if (uomRaw !== undefined) {
    uom = validateUom(uomRaw);
  }

  const allowedValuesRaw = obj['allowedValues'];
  let allowedValues: string[] | undefined;
  if (allowedValuesRaw !== undefined) {
    if (!Array.isArray(allowedValuesRaw)) {
      invalid('payload.allowedValues must be an array');
    }
    if (allowedValuesRaw.length < 1 || allowedValuesRaw.length > 500) {
      invalid('payload.allowedValues length must be between 1 and 500');
    }
    allowedValues = allowedValuesRaw.map((item, index) => {
      if (typeof item !== 'string') {
        invalid('payload.allowedValues[' + index + '] must be a string');
      }
      if (item.length < 1 || item.length > 2000) {
        invalid('payload.allowedValues[' + index + '] length must be between 1 and 2000');
      }
      return item;
    });
  }

  if (valueType === 'numeric' && uom === undefined) {
    invalid('payload.uom is required when valueType is numeric');
  }
  if (valueType !== 'numeric' && uom !== undefined) {
    invalid('payload.uom is only allowed when valueType is numeric');
  }
  if (valueType === 'enum' && allowedValues === undefined) {
    invalid('payload.allowedValues is required when valueType is enum');
  }
  if (valueType !== 'enum' && allowedValues !== undefined) {
    invalid('payload.allowedValues is only allowed when valueType is enum');
  }

  const payload: EngineeringParameterDraftPayload = {
    code,
    valueType,
    scopeKind,
    required,
    validationPolicyRevisionId,
    sourcePolicyRevisionId,
  };
  if (uom !== undefined) {
    payload.uom = uom;
  }
  if (allowedValues !== undefined) {
    payload.allowedValues = allowedValues;
  }
  return payload;
}

export function validateCreateDraftRequest(raw: unknown): CreateDraftRequest {
  const obj = requireObject(raw, 'request');
  assertNoUnknownKeys(obj, TOP_LEVEL_KEYS, 'request');

  if (obj['schemaVersion'] !== 'u21-core.1') {
    invalid('schemaVersion must be u21-core.1');
  }
  const idempotencyKey = requireString(obj, 'idempotencyKey', 'idempotencyKey', 1, 128);
  const businessDate = requireString(obj, 'businessDate', 'businessDate', 10, 10);
  if (!isDateString(businessDate)) {
    invalid('businessDate must be a valid date in YYYY-MM-DD format');
  }
  const reason = requireString(obj, 'reason', 'reason', 1, 2000);
  const approvalRef = optionalUuidString(obj, 'approvalRef', 'approvalRef');
  const dependencySnapshotId = optionalUuidString(obj, 'dependencySnapshotId', 'dependencySnapshotId');
  const payload = validatePayload(obj['payload']);

  const request: CreateDraftRequest = {
    schemaVersion: 'u21-core.1',
    idempotencyKey,
    businessDate,
    reason,
    payload,
  };
  if (approvalRef !== undefined) {
    request.approvalRef = approvalRef;
  }
  if (dependencySnapshotId !== undefined) {
    request.dependencySnapshotId = dependencySnapshotId;
  }
  return request;
}

function copyResponse(response: CreateDraftResponse, replayed: boolean): CreateDraftResponse {
  return {
    status: 'completed',
    receipt: {
      ...response.receipt,
      replayed,
      affectedObjects: response.receipt.affectedObjects.map((item) => ({ ...item })),
    },
    result: { ...response.result },
  };
}

export function executeCreateDraft(
  request: CreateDraftRequest,
  repository: EngineeringParameterRepository,
): CreateDraftResponse {
  const fingerprint = JSON.stringify(request);
  const existing = repository.findCommand(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new CommandError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey has already been used for a different request',
      );
    }
    return copyResponse(existing.response, true);
  }

  const uom = request.payload.uom;
  if (uom !== undefined) {
    const currentVersion = repository.getUomVersion(uom.id);
    if (currentVersion !== undefined && currentVersion !== uom.expectedVersion) {
      throw new CommandError('UOM_VERSION_CONFLICT', 'uom expectedVersion does not match the stored version', {
        uomId: uom.id,
        expectedVersion: uom.expectedVersion,
        currentVersion,
      });
    }
  }

  const draft = repository.createDraft();
  const completedAt = new Date().toISOString();
  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId: randomUUID(),
      commandCode: 'dictionary.engineeringParameter.createDraft',
      idempotencyKey: request.idempotencyKey,
      resultKind: 'draft',
      completedAt,
      replayed: false,
      affectedObjects: [
        {
          objectType: 'engineering_parameter_definition',
          objectId: draft.draftId,
          version: draft.draftVersion,
        },
      ],
    },
    result: {
      draftId: draft.draftId,
      draftVersion: draft.draftVersion,
    },
  };

  repository.saveCommand(request.idempotencyKey, { fingerprint, response });
  return copyResponse(response, false);
}

const defaultRepository = new InMemoryEngineeringParameterRepository();

export function createDraftHandler(
  repository: EngineeringParameterRepository = defaultRepository,
): (raw: unknown) => CreateDraftResponse {
  return (raw: unknown): CreateDraftResponse => {
    const request = validateCreateDraftRequest(raw);
    return executeCreateDraft(request, repository);
  };
}

export const handleCreateDraft = createDraftHandler();
