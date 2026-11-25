import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.route_required.createDraft' as const;

const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;
const POLICY_SCHEMA_VERSION = 'route.required-policy.1' as const;
const MAX_VERSION = 9223372036854775806n;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_BIGINT_PATTERN = /^[1-9][0-9]*$/;

export class HandlerError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'HandlerError';
    this.code = code;
    this.status = status;
  }
}

export interface NormalizedScope {
  legalEntityIds: string[];
  siteIds: string[];
  itemIds: string[];
  partnerIds: string[];
  specRevisionIds: string[];
  operationTypeIds: string[];
}

export interface NormalizedParameters {
  schemaVersion: typeof POLICY_SCHEMA_VERSION;
  scopeKind: 'route_step';
  defaultMode: 'inherit_definition' | 'explicit_member';
  optionalOverride: 'forbid' | 'limited_approval';
  extraDefinitions: 'reject';
}

export interface NormalizedPayload {
  parameterFamily: 'route_required';
  definition: { id: string; expectedVersion: string };
  profileAdoptionId: string;
  engineManifestRevisionId: string;
  parameters: NormalizedParameters;
  scope: NormalizedScope;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: NormalizedPayload;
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
    commandCode: typeof COMMAND_CODE;
    idempotencyKey: string;
    completedAt: string;
    resultKind: 'native_rule_authored';
    replayed: boolean;
    affectedObjects: AffectedObject[];
  };
  result: {
    ruleRevisionId: string;
    ruleVersion: string;
  };
}

export interface StoredDraft {
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface DraftStore {
  get(key: string): StoredDraft | undefined;
  set(key: string, value: StoredDraft): void;
}

export class InMemoryDraftStore implements DraftStore {
  private readonly entries = new Map<string, StoredDraft>();

  get(key: string): StoredDraft | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: StoredDraft): void {
    this.entries.set(key, value);
  }
}

export interface CreateDraftHandlerOptions {
  store?: DraftStore;
  now?: () => Date;
  newId?: () => string;
}

export type CreateDraftHandlerResult =
  | { ok: true; value: CreateDraftResponse }
  | { ok: false; error: { code: string; status: number; message: string } };

export type CreateDraftHandler = (raw: unknown) => CreateDraftHandlerResult;

function invalid(message: string): HandlerError {
  return new HandlerError('INVALID_REQUEST', 400, message);
}

function expectRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertNoUnknown(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw invalid(`${path}.${key} is not allowed`);
    }
  }
}

function expectString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    throw invalid(`${path} must be a string`);
  }
  if (value.length < minLength || value.length > maxLength) {
    throw invalid(`${path} length must be between ${minLength} and ${maxLength}`);
  }
  return value;
}

function expectConst<T extends string>(value: unknown, path: string, expected: T): T {
  if (value !== expected) {
    throw invalid(`${path} must be "${expected}"`);
  }
  return expected;
}

function expectEnum<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw invalid(`${path} must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

function expectUuid(value: unknown, path: string): string {
  const text = expectString(value, path, 36, 36);
  if (!UUID_PATTERN.test(text)) {
    throw invalid(`${path} must be a UUID`);
  }
  return text;
}

function expectDate(value: unknown, path: string): string {
  const text = expectString(value, path, 10, 10);
  if (!DATE_PATTERN.test(text)) {
    throw invalid(`${path} must be a date in YYYY-MM-DD format`);
  }
  const parsed = new Date(`${text}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw invalid(`${path} must be a real calendar date`);
  }
  return text;
}

function expectBigintString(value: unknown, path: string): string {
  const text = expectString(value, path, 1, 19);
  if (!POSITIVE_BIGINT_PATTERN.test(text)) {
    throw invalid(`${path} must be a positive BIGINT decimal string without leading zeroes`);
  }
  if (BigInt(text) > MAX_VERSION) {
    throw invalid(`${path} exceeds the supported BIGINT range`);
  }
  return text;
}

function expectUuidArray(value: unknown, path: string, minItems: number): string[] {
  if (!Array.isArray(value)) {
    throw invalid(`${path} must be an array`);
  }
  if (value.length < minItems || value.length > 500) {
    throw invalid(`${path} must contain between ${minItems} and 500 items`);
  }
  const items: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    items.push(expectUuid(value[index], `${path}[${index}]`));
  }
  if (new Set(items).size !== items.length) {
    throw invalid(`${path} items must be unique`);
  }
  return [...items].sort((left, right) => left.localeCompare(right));
}

function expectOptionalUuidArray(value: unknown, path: string): string[] {
  if (value === undefined) {
    return [];
  }
  return expectUuidArray(value, path, 0);
}

function parseScope(value: unknown): NormalizedScope {
  const scope = expectRecord(value, 'payload.scope');
  assertNoUnknown(
    scope,
    ['legalEntityIds', 'siteIds', 'itemIds', 'partnerIds', 'specRevisionIds', 'operationTypeIds'],
    'payload.scope',
  );
  return {
    legalEntityIds: expectUuidArray(scope['legalEntityIds'], 'payload.scope.legalEntityIds', 1),
    siteIds: expectOptionalUuidArray(scope['siteIds'], 'payload.scope.siteIds'),
    itemIds: expectOptionalUuidArray(scope['itemIds'], 'payload.scope.itemIds'),
    partnerIds: expectOptionalUuidArray(scope['partnerIds'], 'payload.scope.partnerIds'),
    specRevisionIds: expectOptionalUuidArray(scope['specRevisionIds'], 'payload.scope.specRevisionIds'),
    operationTypeIds: expectOptionalUuidArray(scope['operationTypeIds'], 'payload.scope.operationTypeIds'),
  };
}

function parseParameters(value: unknown): NormalizedParameters {
  const parameters = expectRecord(value, 'payload.parameters');
  assertNoUnknown(
    parameters,
    ['schemaVersion', 'scopeKind', 'defaultMode', 'optionalOverride', 'extraDefinitions'],
    'payload.parameters',
  );
  return {
    schemaVersion: expectConst(parameters['schemaVersion'], 'payload.parameters.schemaVersion', POLICY_SCHEMA_VERSION),
    scopeKind: expectConst(parameters['scopeKind'], 'payload.parameters.scopeKind', 'route_step'),
    defaultMode: expectEnum(parameters['defaultMode'], 'payload.parameters.defaultMode', [
      'inherit_definition',
      'explicit_member',
    ]),
    optionalOverride: expectEnum(parameters['optionalOverride'], 'payload.parameters.optionalOverride', [
      'forbid',
      'limited_approval',
    ]),
    extraDefinitions: expectConst(parameters['extraDefinitions'], 'payload.parameters.extraDefinitions', 'reject'),
  };
}

function parseDefinition(value: unknown): { id: string; expectedVersion: string } {
  const definition = expectRecord(value, 'payload.definition');
  assertNoUnknown(definition, ['id', 'expectedVersion'], 'payload.definition');
  return {
    id: expectUuid(definition['id'], 'payload.definition.id'),
    expectedVersion: expectBigintString(definition['expectedVersion'], 'payload.definition.expectedVersion'),
  };
}

function parsePayload(value: unknown): NormalizedPayload {
  const payload = expectRecord(value, 'payload');
  assertNoUnknown(
    payload,
    ['parameterFamily', 'definition', 'profileAdoptionId', 'engineManifestRevisionId', 'parameters', 'scope'],
    'payload',
  );
  return {
    parameterFamily: expectConst(payload['parameterFamily'], 'payload.parameterFamily', 'route_required'),
    definition: parseDefinition(payload['definition']),
    profileAdoptionId: expectUuid(payload['profileAdoptionId'], 'payload.profileAdoptionId'),
    engineManifestRevisionId: expectUuid(payload['engineManifestRevisionId'], 'payload.engineManifestRevisionId'),
    parameters: parseParameters(payload['parameters']),
    scope: parseScope(payload['scope']),
  };
}

export function parseRequest(raw: unknown): CreateDraftRequest {
  const request = expectRecord(raw, 'request');
  assertNoUnknown(request, ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'], 'request');
  return {
    schemaVersion: expectConst(request['schemaVersion'], 'schemaVersion', SCHEMA_VERSION),
    idempotencyKey: expectString(request['idempotencyKey'], 'idempotencyKey', 1, 128),
    businessDate: expectDate(request['businessDate'], 'businessDate'),
    reason: expectString(request['reason'], 'reason', 1, 2000),
    payload: parsePayload(request['payload']),
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort((left, right) => left.localeCompare(right))
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

export function fingerprintRequest(request: CreateDraftRequest): string {
  return createHash('sha256').update(stableStringify(request)).digest('hex');
}

function incrementVersion(version: string): string {
  const next = BigInt(version) + 1n;
  return (next > MAX_VERSION ? MAX_VERSION : next).toString();
}

function formatDateTime(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, -1)}000Z`;
}

interface ResolvedDependencies {
  store: DraftStore;
  now: () => Date;
  newId: () => string;
}

function buildResponse(request: CreateDraftRequest, deps: ResolvedDependencies): CreateDraftResponse {
  const ruleRevisionId = deps.newId();
  const controlId = deps.newId();
  const receiptId = deps.newId();
  const committedVersion = incrementVersion(request.payload.definition.expectedVersion);
  return {
    status: 'completed',
    receipt: {
      receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      completedAt: formatDateTime(deps.now()),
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
    result: {
      ruleRevisionId,
      ruleVersion: committedVersion,
    },
  };
}

function asReplay(response: CreateDraftResponse): CreateDraftResponse {
  return {
    status: response.status,
    receipt: {
      ...response.receipt,
      replayed: true,
      affectedObjects: response.receipt.affectedObjects.map((item) => ({
        objectType: item.objectType,
        objectId: item.objectId,
        revisionRef: { kind: item.revisionRef.kind, committedVersion: item.revisionRef.committedVersion },
      })),
    },
    result: { ...response.result },
  };
}

export function createCreateDraftHandler(options: CreateDraftHandlerOptions = {}): CreateDraftHandler {
  const deps: ResolvedDependencies = {
    store: options.store ?? new InMemoryDraftStore(),
    now: options.now ?? (() => new Date()),
    newId: options.newId ?? (() => randomUUID()),
  };

  return (raw: unknown): CreateDraftHandlerResult => {
    try {
      const request = parseRequest(raw);
      const fingerprint = fingerprintRequest(request);
      const existing = deps.store.get(request.idempotencyKey);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint) {
          throw new HandlerError(
            'IDEMPOTENCY_CONFLICT',
            409,
            'idempotencyKey has already been used with a different request payload',
          );
        }
        return { ok: true, value: asReplay(existing.response) };
      }
      const response = buildResponse(request, deps);
      deps.store.set(request.idempotencyKey, { fingerprint, response });
      return { ok: true, value: response };
    } catch (error: unknown) {
      if (error instanceof HandlerError) {
        return { ok: false, error: { code: error.code, status: error.status, message: error.message } };
      }
      throw error;
    }
  };
}
