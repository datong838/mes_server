import { createHash, randomUUID } from 'node:crypto';

export const CREATE_DRAFT_SCHEMA_VERSION = 'u23-simulation-governance.design.1' as const;
export const CREATE_DRAFT_COMMAND_CODE = 'simulation.profileAdoption.createDraft' as const;

export type CreateDraftErrorCode = 'VALIDATION_ERROR' | 'IDEMPOTENCY_CONFLICT' | 'INTERNAL_ERROR';

export class CreateDraftError extends Error {
  readonly code: CreateDraftErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: CreateDraftErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'CreateDraftError';
    this.code = code;
    this.details = details;
  }
}

export interface CreateDraftRequest {
  schemaVersion: typeof CREATE_DRAFT_SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    definition: {
      id: string;
      expectedVersion: string;
    };
    profileRevisionId: string;
    profileContentDigest: string;
    scope: {
      legalEntityIds: string[];
      siteIds: string[];
      purposeCode: 'simulation_governance';
    };
    draftPolicyRevisionId: string;
    sourceEvidenceRevisionIds: string[];
  };
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: {
    receiptId: string;
    commandCode: typeof CREATE_DRAFT_COMMAND_CODE;
    idempotencyKey: string;
    resultKind: 'draft';
    completedAt: string;
    replayed: boolean;
    affectedObjects: Array<{
      objectType: 'domain_draft';
      objectId: string;
      revisionRef: {
        kind: 'cas';
        committedVersion: string;
      };
    }>;
  };
}

interface StoredCreateDraft {
  readonly requestFingerprint: string;
  readonly response: CreateDraftResponse;
}

class InMemoryCreateDraftRepository {
  private readonly records = new Map<string, StoredCreateDraft>();

  get(idempotencyKey: string): StoredCreateDraft | undefined {
    return this.records.get(idempotencyKey);
  }

  save(idempotencyKey: string, record: StoredCreateDraft): void {
    this.records.set(idempotencyKey, record);
  }
}

export interface CreateDraftHandlerOptions {
  readonly now?: () => Date;
  readonly generateId?: () => string;
}

export class ProfileAdoptionCreateDraftHandler {
  private readonly repository = new InMemoryCreateDraftRepository();
  private readonly now: () => Date;
  private readonly generateId: () => string;

  constructor(options: CreateDraftHandlerOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.generateId = options.generateId ?? randomUUID;
  }

  async handle(rawInput: unknown): Promise<CreateDraftResponse> {
    const request = validateCreateDraftRequest(rawInput);
    const fingerprint = fingerprintRequest(request);
    const existing = this.repository.get(request.idempotencyKey);

    if (existing !== undefined) {
      if (existing.requestFingerprint !== fingerprint) {
        throw new CreateDraftError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey has already been used with a different request payload',
          { idempotencyKey: request.idempotencyKey },
        );
      }
      return replayResponse(existing.response);
    }

    const committedVersion = incrementDecimalString(request.payload.definition.expectedVersion);
    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId: this.generateId(),
        commandCode: CREATE_DRAFT_COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: 'draft',
        completedAt: this.now().toISOString(),
        replayed: false,
        affectedObjects: [
          {
            objectType: 'domain_draft',
            objectId: this.generateId(),
            revisionRef: {
              kind: 'cas',
              committedVersion,
            },
          },
        ],
      },
    };

    this.repository.save(request.idempotencyKey, { requestFingerprint: fingerprint, response });
    return response;
  }
}

export function createProfileAdoptionCreateDraftHandler(
  options: CreateDraftHandlerOptions = {},
): ProfileAdoptionCreateDraftHandler {
  return new ProfileAdoptionCreateDraftHandler(options);
}

const defaultHandler = createProfileAdoptionCreateDraftHandler();

export const handler = (input: unknown): Promise<CreateDraftResponse> => defaultHandler.handle(input);
export const handleCreateDraft = handler;
export default handler;

const ISO_DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const POSITIVE_BIGINT_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_BIGINT_DECIMAL = '9223372036854775807';

function validateCreateDraftRequest(rawInput: unknown): CreateDraftRequest {
  const root = expectObject(rawInput, '$');
  assertNoUnknownKeys(root, ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'], '$');

  if (root.schemaVersion !== CREATE_DRAFT_SCHEMA_VERSION) {
    throw validationError('$.schemaVersion', `must equal ${CREATE_DRAFT_SCHEMA_VERSION}`);
  }

  const idempotencyKey = expectString(root.idempotencyKey, '$.idempotencyKey', 1, 128);
  const businessDate = expectIsoDate(root.businessDate, '$.businessDate');
  const reason = expectString(root.reason, '$.reason', 1, 2000);
  const payload = expectObject(root.payload, '$.payload');
  assertNoUnknownKeys(
    payload,
    [
      'definition',
      'profileRevisionId',
      'profileContentDigest',
      'scope',
      'draftPolicyRevisionId',
      'sourceEvidenceRevisionIds',
    ],
    '$.payload',
  );

  const definition = expectObject(payload.definition, '$.payload.definition');
  assertNoUnknownKeys(definition, ['id', 'expectedVersion'], '$.payload.definition');
  const definitionId = expectUuid(definition.id, '$.payload.definition.id');
  const expectedVersion = expectPositiveBigIntString(
    definition.expectedVersion,
    '$.payload.definition.expectedVersion',
  );

  const profileRevisionId = expectUuid(payload.profileRevisionId, '$.payload.profileRevisionId');
  const profileContentDigest = expectDigest(payload.profileContentDigest, '$.payload.profileContentDigest');

  const scope = expectObject(payload.scope, '$.payload.scope');
  assertNoUnknownKeys(scope, ['legalEntityIds', 'siteIds', 'purposeCode'], '$.payload.scope');
  const legalEntityIds = expectUuidArray(scope.legalEntityIds, '$.payload.scope.legalEntityIds', 1, 100);
  const siteIds = expectUuidArray(scope.siteIds, '$.payload.scope.siteIds', 0, 500);
  if (scope.purposeCode !== 'simulation_governance') {
    throw validationError('$.payload.scope.purposeCode', 'must equal simulation_governance');
  }

  const draftPolicyRevisionId = expectUuid(
    payload.draftPolicyRevisionId,
    '$.payload.draftPolicyRevisionId',
  );
  const sourceEvidenceRevisionIds = expectUuidArray(
    payload.sourceEvidenceRevisionIds,
    '$.payload.sourceEvidenceRevisionIds',
    1,
    100,
  );

  return {
    schemaVersion: CREATE_DRAFT_SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: {
      definition: {
        id: definitionId,
        expectedVersion,
      },
      profileRevisionId,
      profileContentDigest,
      scope: {
        legalEntityIds,
        siteIds,
        purposeCode: 'simulation_governance',
      },
      draftPolicyRevisionId,
      sourceEvidenceRevisionIds,
    },
  };
}

function fingerprintRequest(request: CreateDraftRequest): string {
  return createHash('sha256').update(stableStringify(request)).digest('hex');
}

function replayResponse(response: CreateDraftResponse): CreateDraftResponse {
  return {
    status: response.status,
    receipt: {
      ...response.receipt,
      replayed: true,
      affectedObjects: response.receipt.affectedObjects.map((object) => ({
        objectType: object.objectType,
        objectId: object.objectId,
        revisionRef: {
          ...object.revisionRef,
        },
      })),
    },
  };
}

function validationError(path: string, message: string): CreateDraftError {
  return new CreateDraftError('VALIDATION_ERROR', `${path}: ${message}`, { path });
}

function expectObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw validationError(path, 'must be an object');
  }
  return value as Record<string, unknown>;
}

function assertNoUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw validationError(`${path}.${key}`, 'is not allowed');
    }
  }
}

function expectString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    throw validationError(path, 'must be a string');
  }
  if (value.length < minLength || value.length > maxLength) {
    throw validationError(path, `length must be between ${minLength} and ${maxLength}`);
  }
  return value;
}

function expectIsoDate(value: unknown, path: string): string {
  if (typeof value !== 'string' || !ISO_DATE_PATTERN.test(value) || !isRealCalendarDate(value)) {
    throw validationError(path, 'must be a valid ISO date (YYYY-MM-DD)');
  }
  return value;
}

function isRealCalendarDate(value: string): boolean {
  const [yearPart, monthPart, dayPart] = value.split('-');
  if (yearPart === undefined || monthPart === undefined || dayPart === undefined) {
    return false;
  }
  const year = Number(yearPart);
  const month = Number(monthPart);
  const day = Number(dayPart);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function expectUuid(value: unknown, path: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw validationError(path, 'must be a UUID');
  }
  return value;
}

function expectDigest(value: unknown, path: string): string {
  if (typeof value !== 'string' || !SHA256_HEX_PATTERN.test(value)) {
    throw validationError(path, 'must be a lowercase sha256 hex digest');
  }
  return value;
}

function expectUuidArray(value: unknown, path: string, minItems: number, maxItems: number): string[] {
  if (!Array.isArray(value)) {
    throw validationError(path, 'must be an array');
  }
  if (value.length < minItems || value.length > maxItems) {
    throw validationError(path, `item count must be between ${minItems} and ${maxItems}`);
  }
  return value.map((item, index) => expectUuid(item, `${path}[${index}]`));
}

function expectPositiveBigIntString(value: unknown, path: string): string {
  if (typeof value !== 'string' || !isPositiveBigIntDecimal(value)) {
    throw validationError(path, 'must be a positive BIGINT decimal string within signed 64-bit range');
  }
  return value;
}

function isPositiveBigIntDecimal(value: string): boolean {
  if (!POSITIVE_BIGINT_PATTERN.test(value)) {
    return false;
  }
  if (value.length < MAX_BIGINT_DECIMAL.length) {
    return true;
  }
  return value <= MAX_BIGINT_DECIMAL;
}

function incrementDecimalString(value: string): string {
  if (value === MAX_BIGINT_DECIMAL) {
    throw validationError(
      '$.payload.definition.expectedVersion',
      'cannot be incremented beyond BIGINT max',
    );
  }
  const digits = value.split('');
  let carry = 1;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    const next = Number(digits[index]) + carry;
    digits[index] = String(next % 10);
    carry = next >= 10 ? 1 : 0;
    if (carry === 0) {
      break;
    }
  }
  if (carry === 1) {
    digits.unshift('1');
  }
  return digits.join('');
}

function stableStringify(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  const valueType = typeof value;
  if (valueType === 'string') {
    return JSON.stringify(value) ?? '""';
  }
  if (valueType === 'number' || valueType === 'boolean') {
    return String(value);
  }
  if (valueType === 'undefined') {
    return 'undefined';
  }
  if (valueType === 'object') {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableStringify(item)).join(',')}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
