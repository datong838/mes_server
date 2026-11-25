import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = 'u22-sales-engineering-plan.design.1' as const;
export const COMMAND_CODE = 'engineering.route.createDraft' as const;
export const CONTENT_CONTRACT_CODE = 'chain436-draft-content/engineering.route.1' as const;

const REQUEST_FIELDS = [
  'schemaVersion',
  'commandCode',
  'businessIntent',
  'source',
  'guard',
  'nativeRequest',
] as const;

export type JsonObject = Record<string, unknown>;

export type CommandErrorCode =
  | 'INVALID_REQUEST'
  | 'MISSING_FIELD'
  | 'UNKNOWN_FIELD'
  | 'INVALID_SCHEMA_VERSION'
  | 'INVALID_COMMAND_CODE'
  | 'INVALID_DOCUMENT_REF'
  | 'INVALID_NATIVE_REQUEST'
  | 'IDEMPOTENCY_CONFLICT';

export class CommandError extends Error {
  readonly code: CommandErrorCode;
  readonly details: JsonObject;

  constructor(code: CommandErrorCode, message: string, details: JsonObject = {}) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.details = details;
  }
}

export function isCommandError(value: unknown): value is CommandError {
  return value instanceof CommandError;
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface ValidatedRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly commandCode: typeof COMMAND_CODE;
  readonly businessIntent: JsonObject;
  readonly source: JsonObject;
  readonly guard: JsonObject;
  readonly nativeRequest: JsonObject;
}

export interface DraftContent {
  readonly draftId: string;
  readonly draftRevisionId: string;
  readonly contentSchemaRevisionId: string;
  readonly contentDigest: string;
  readonly contentContractCode: typeof CONTENT_CONTRACT_CODE;
  readonly lineCodecRegistry: JsonObject;
}

export interface CreateDraftResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly commandCode: typeof COMMAND_CODE;
  readonly nativeResponse: JsonObject;
  readonly sourceUsed: JsonObject;
  readonly effectDecision: 'allowed_domain_effect';
  readonly diagnostic: JsonObject | null;
  readonly draftContent: DraftContent;
}

export interface DraftRecord {
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly response: CreateDraftResponse;
}

export interface DraftRepository {
  findByIdempotencyKey(key: string): DraftRecord | null;
  save(record: DraftRecord): void;
}

export class InMemoryDraftRepository implements DraftRepository {
  private readonly records = new Map<string, DraftRecord>();

  findByIdempotencyKey(key: string): DraftRecord | null {
    return this.records.get(key) ?? null;
  }

  save(record: DraftRecord): void {
    const existing = this.records.get(record.idempotencyKey);
    if (existing !== undefined) {
      if (existing.payloadDigest !== record.payloadDigest) {
        throw new CommandError(
          'IDEMPOTENCY_CONFLICT',
          'an existing draft was created with a different payload for the same idempotency key',
          { idempotencyKey: record.idempotencyKey },
        );
      }
      return;
    }
    this.records.set(record.idempotencyKey, record);
  }

  clear(): void {
    this.records.clear();
  }

  get size(): number {
    return this.records.size;
  }

  list(): DraftRecord[] {
    return [...this.records.values()];
  }
}

function assertDocumentRef(value: unknown, field: string): JsonObject {
  if (!isPlainObject(value)) {
    throw new CommandError('INVALID_DOCUMENT_REF', `field "${field}" must be a document reference object`, {
      field,
    });
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    throw new CommandError('INVALID_DOCUMENT_REF', `field "${field}" must not be an empty object`, { field });
  }
  for (const refKey of ['refId', 'refType', 'urn'] as const) {
    if (Object.prototype.hasOwnProperty.call(value, refKey)) {
      const refValue = value[refKey];
      if (typeof refValue !== 'string' || refValue.trim().length === 0) {
        throw new CommandError(
          'INVALID_DOCUMENT_REF',
          `field "${field}.${refKey}" must be a non-empty string`,
          { field, refKey },
        );
      }
    }
  }
  const hasStringReference = entries.some(
    ([, candidate]) => typeof candidate === 'string' && candidate.trim().length > 0,
  );
  if (!hasStringReference) {
    throw new CommandError(
      'INVALID_DOCUMENT_REF',
      `field "${field}" must carry at least one non-empty string reference`,
      { field },
    );
  }
  return value;
}

function assertNativeRequest(value: unknown, field: string): JsonObject {
  if (!isPlainObject(value)) {
    throw new CommandError('INVALID_NATIVE_REQUEST', `field "${field}" must be an object`, { field });
  }
  if (Object.keys(value).length === 0) {
    throw new CommandError('INVALID_NATIVE_REQUEST', `field "${field}" must not be empty`, { field });
  }
  return value;
}

export function validateCreateDraftRequest(input: unknown): ValidatedRequest {
  if (!isPlainObject(input)) {
    throw new CommandError('INVALID_REQUEST', 'request body must be a JSON object');
  }
  for (const key of Object.keys(input)) {
    if (!(REQUEST_FIELDS as readonly string[]).includes(key)) {
      throw new CommandError('UNKNOWN_FIELD', `unexpected request field "${key}"`, { field: key });
    }
  }
  for (const field of REQUEST_FIELDS) {
    if (
      !Object.prototype.hasOwnProperty.call(input, field) ||
      input[field] === undefined ||
      input[field] === null
    ) {
      throw new CommandError('MISSING_FIELD', `missing required request field "${field}"`, { field });
    }
  }
  if (input.schemaVersion !== SCHEMA_VERSION) {
    throw new CommandError('INVALID_SCHEMA_VERSION', 'unsupported schemaVersion', {
      expected: SCHEMA_VERSION,
    });
  }
  if (input.commandCode !== COMMAND_CODE) {
    throw new CommandError('INVALID_COMMAND_CODE', 'unsupported commandCode', {
      expected: COMMAND_CODE,
    });
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    commandCode: COMMAND_CODE,
    businessIntent: assertDocumentRef(input.businessIntent, 'businessIntent'),
    source: assertDocumentRef(input.source, 'source'),
    guard: assertDocumentRef(input.guard, 'guard'),
    nativeRequest: assertNativeRequest(input.nativeRequest, 'nativeRequest'),
  };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (isPlainObject(value)) {
    const sorted: JsonObject = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalize(value[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function cloneJson(value: JsonObject): JsonObject {
  return JSON.parse(canonicalJson(value)) as JsonObject;
}

function deterministicUuid(seed: string, namespace: string): string {
  const hash = createHash('sha256').update(`${namespace}:${seed}`, 'utf8').digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x50, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value as JsonObject)) {
      deepFreeze((value as JsonObject)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

export function executeCreateDraft(input: unknown, repository: DraftRepository): CreateDraftResponse {
  const request = validateCreateDraftRequest(input);

  const idempotencyKey = sha256Hex(
    canonicalJson({ businessIntent: request.businessIntent, source: request.source }),
  );
  const payloadDigest = sha256Hex(
    canonicalJson({
      businessIntent: request.businessIntent,
      source: request.source,
      guard: request.guard,
      nativeRequest: request.nativeRequest,
    }),
  );

  const existing = repository.findByIdempotencyKey(idempotencyKey);
  if (existing !== null) {
    if (existing.payloadDigest !== payloadDigest) {
      throw new CommandError(
        'IDEMPOTENCY_CONFLICT',
        'an existing draft was created with a different payload for the same idempotency key',
        { idempotencyKey },
      );
    }
    return existing.response;
  }

  const draftId = deterministicUuid(payloadDigest, 'draft');
  const draftRevisionId = deterministicUuid(payloadDigest, 'draft-revision');
  const contentSchemaRevisionId = deterministicUuid(
    `${SCHEMA_VERSION}|${CONTENT_CONTRACT_CODE}`,
    'content-schema-revision',
  );
  const contentDigest = sha256Hex(
    canonicalJson({ contentContractCode: CONTENT_CONTRACT_CODE, payloadDigest }),
  );

  const response = deepFreeze<CreateDraftResponse>({
    schemaVersion: SCHEMA_VERSION,
    commandCode: COMMAND_CODE,
    nativeResponse: {
      nativeCommand: 'engineering.route.native.createDraft',
      nativeStatus: 'accepted',
      draftId,
      draftRevisionId,
      contentContractCode: CONTENT_CONTRACT_CODE,
      contentDigest,
    },
    sourceUsed: cloneJson(request.source),
    effectDecision: 'allowed_domain_effect',
    diagnostic: null,
    draftContent: {
      draftId,
      draftRevisionId,
      contentSchemaRevisionId,
      contentDigest,
      contentContractCode: CONTENT_CONTRACT_CODE,
      lineCodecRegistry: {
        refType: 'line-codec-registry',
        refId: 'chain436-line-codec/engineering.route/1',
        revision: '1',
      },
    },
  });

  repository.save({ idempotencyKey, payloadDigest, response });

  return response;
}

export interface CreateDraftDeps {
  readonly repository: DraftRepository;
}

export type CreateDraftHandlerFn = (input: unknown) => Promise<CreateDraftResponse>;

export function createCreateDraftHandler(deps: Partial<CreateDraftDeps> = {}): CreateDraftHandlerFn {
  const repository = deps.repository ?? new InMemoryDraftRepository();
  return async (input: unknown): Promise<CreateDraftResponse> => executeCreateDraft(input, repository);
}

export const createDraft: CreateDraftHandlerFn = createCreateDraftHandler();
