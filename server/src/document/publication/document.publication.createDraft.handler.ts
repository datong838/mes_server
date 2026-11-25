import { createHash, randomUUID } from 'node:crypto';

export const API_ID = 'document.publication.createDraft' as const;
export const SCHEMA_VERSION = 'u21-content-lifecycle.design.1' as const;
export const STAGE = 'publication_draft' as const;
export const REQUEST_SCHEMA_ID =
  'urn:mrpmes:content420:document.publication.createDraft.request' as const;
export const RESPONSE_SCHEMA_ID =
  'urn:mrpmes:content420:document.publication.createDraft.response' as const;

export const CONTRACT = {
  apiId: API_ID,
  requestSchemaId: REQUEST_SCHEMA_ID,
  responseSchemaId: RESPONSE_SCHEMA_ID,
  schemaVersion: SCHEMA_VERSION,
  stage: STAGE,
} as const;

/* ------------------------------------------------------------------ */
/* Types derived from the frozen contracts                             */
/* ------------------------------------------------------------------ */

export type CreatedKind = 'draft' | 'draft_revision' | 'release_control';

export type ChangedKind =
  | 'document'
  | 'file_transfer'
  | 'document_revision'
  | 'release_control'
  | 'publication'
  | 'access_control'
  | 'access_revision'
  | 'article'
  | 'article_revision'
  | 'membership'
  | 'ingest_job'
  | 'index_task'
  | 'index_generation'
  | 'generation_chunk'
  | 'invalidation_task'
  | 'read_context'
  | 'audit_event'
  | 'scan_result'
  | 'draft'
  | 'draft_revision';

export interface CreatedRecord {
  readonly kind: CreatedKind;
  readonly id: string;
  readonly auditCreatedAt: string | null;
}

export interface ChangedRecord {
  readonly kind: ChangedKind;
  readonly id: string;
  readonly committedVersion: string;
}

export interface CreateDraftResult {
  readonly created: CreatedRecord[];
  readonly changed: ChangedRecord[];
  readonly stage: typeof STAGE;
  readonly permittedExplanation: string;
  readonly businessDomainCommandsExecuted: false;
  readonly networkDeliveryClaimed: false;
  readonly executionAuthorizationGranted: false;
}

export interface CreateDraftResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly receiptId: string;
  readonly completedAt: string;
  readonly result: CreateDraftResult;
}

export interface DocumentRefInput {
  readonly [key: string]: unknown;
}

export interface ReleaseTargetInput {
  readonly [key: string]: unknown;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly currentSource: DocumentRefInput;
  readonly iamVector: DocumentRefInput;
  readonly target: ReleaseTargetInput;
  readonly body: DocumentRefInput;
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_SCHEMA_VERSION'
  | 'INVALID_REF'
  | 'INVALID_TARGET'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';

export class CreateDraftError extends Error {
  readonly code: ErrorCode;
  readonly field?: string;

  constructor(code: ErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'CreateDraftError';
    this.code = code;
    if (field !== undefined) {
      this.field = field;
    }
  }
}

function statusForCode(code: ErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
    case 'MISSING_FIELD':
    case 'INVALID_SCHEMA_VERSION':
    case 'INVALID_REF':
    case 'INVALID_TARGET':
      return 400;
    case 'CONFLICT':
      return 409;
    case 'INTERNAL_ERROR':
      return 500;
  }
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

const REQUEST_KEYS: readonly string[] = [
  'schemaVersion',
  'currentSource',
  'iamVector',
  'target',
  'body',
];

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_RE = /^[1-9][0-9]{0,18}$/;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRef(field: string, value: unknown): DocumentRefInput {
  if (value === undefined || value === null) {
    throw new CreateDraftError('MISSING_FIELD', `${field} is required`, field);
  }
  if (!isPlainObject(value)) {
    throw new CreateDraftError('INVALID_REF', `${field} must be a JSON object`, field);
  }
  if (Object.keys(value).length === 0) {
    throw new CreateDraftError(
      'INVALID_REF',
      `${field} must describe at least one reference property`,
      field,
    );
  }
  const id = value['id'];
  if (id !== undefined && (typeof id !== 'string' || !UUID_RE.test(id))) {
    throw new CreateDraftError(
      'INVALID_REF',
      `${field}.id must be a uuid string when present`,
      `${field}.id`,
    );
  }
  const revision = value['revision'];
  if (
    revision !== undefined &&
    revision !== null &&
    (typeof revision !== 'string' || !VERSION_RE.test(revision))
  ) {
    throw new CreateDraftError(
      'INVALID_REF',
      `${field}.revision must be a positive integer string when present`,
      `${field}.revision`,
    );
  }
  return value;
}

function validateTarget(value: unknown): ReleaseTargetInput {
  if (value === undefined || value === null) {
    throw new CreateDraftError('MISSING_FIELD', 'target is required', 'target');
  }
  if (!isPlainObject(value)) {
    throw new CreateDraftError('INVALID_TARGET', 'target must be a JSON object', 'target');
  }
  if (Object.keys(value).length === 0) {
    throw new CreateDraftError(
      'INVALID_TARGET',
      'target must describe at least one property',
      'target',
    );
  }
  const channel = value['channel'];
  if (channel !== undefined) {
    if (typeof channel !== 'string' || channel.length < 1 || channel.length > 64) {
      throw new CreateDraftError(
        'INVALID_TARGET',
        'target.channel must be a non-empty string of at most 64 characters',
        'target.channel',
      );
    }
  }
  const version = value['version'];
  if (version !== undefined && version !== null) {
    if (typeof version !== 'string' || !VERSION_RE.test(version)) {
      throw new CreateDraftError(
        'INVALID_TARGET',
        'target.version must be a positive integer string when present',
        'target.version',
      );
    }
  }
  return value;
}

export function validateCreateDraftRequest(input: unknown): CreateDraftRequest {
  if (!isPlainObject(input)) {
    throw new CreateDraftError(
      'INVALID_ARGUMENT',
      'request body must be a JSON object',
    );
  }
  for (const key of Object.keys(input)) {
    if (!REQUEST_KEYS.includes(key)) {
      throw new CreateDraftError(
        'INVALID_ARGUMENT',
        `unexpected property "${key}" in request body`,
        key,
      );
    }
  }
  const schemaVersion = input['schemaVersion'];
  if (schemaVersion === undefined || schemaVersion === null) {
    throw new CreateDraftError(
      'MISSING_FIELD',
      'schemaVersion is required',
      'schemaVersion',
    );
  }
  if (schemaVersion !== SCHEMA_VERSION) {
    throw new CreateDraftError(
      'INVALID_SCHEMA_VERSION',
      `schemaVersion must be "${SCHEMA_VERSION}"`,
      'schemaVersion',
    );
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    currentSource: validateRef('currentSource', input['currentSource']),
    iamVector: validateRef('iamVector', input['iamVector']),
    target: validateTarget(input['target']),
    body: validateRef('body', input['body']),
  };
}

/* ------------------------------------------------------------------ */
/* Repo (in-memory receipt store) and clock                             */
/* ------------------------------------------------------------------ */

export interface CreateDraftStore {
  get(key: string): CreateDraftResponse | undefined;
  set(key: string, value: CreateDraftResponse): void;
  nextCommittedVersion(scope: string): string;
}

export class InMemoryCreateDraftStore implements CreateDraftStore {
  private readonly receipts = new Map<string, CreateDraftResponse>();
  private readonly counters = new Map<string, number>();

  get(key: string): CreateDraftResponse | undefined {
    return this.receipts.get(key);
  }

  set(key: string, value: CreateDraftResponse): void {
    this.receipts.set(key, value);
  }

  nextCommittedVersion(scope: string): string {
    const next = (this.counters.get(scope) ?? 0) + 1;
    this.counters.set(scope, next);
    return String(next);
  }

  get size(): number {
    return this.receipts.size;
  }

  clear(): void {
    this.receipts.clear();
    this.counters.clear();
  }
}

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

export const defaultCreateDraftStore = new InMemoryCreateDraftStore();

export interface CreateDraftDeps {
  store?: CreateDraftStore;
  clock?: Clock;
}

/* ------------------------------------------------------------------ */
/* Service                                                             */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const parts = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${parts.join(',')}}`;
}

function idempotencyKey(request: CreateDraftRequest): string {
  return createHash('sha256')
    .update(API_ID)
    .update('|')
    .update(stableStringify(request))
    .digest('hex');
}

function committedVersionScope(request: CreateDraftRequest): string {
  const target = stableStringify(request.target);
  const source = stableStringify(request.currentSource);
  return `${source}|${target}`;
}

function readStringProperty(
  record: Record<string, unknown>,
  key: string,
  fallback: string,
): string {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function buildPermittedExplanation(request: CreateDraftRequest): string {
  const channel = readStringProperty(request.target, 'channel', 'unspecified');
  const sourceId = readStringProperty(request.currentSource, 'id', 'unspecified');
  const bodyId = readStringProperty(request.body, 'id', 'unspecified');
  const text =
    `Publication draft staged for channel "${channel}" from source "${sourceId}" ` +
    `with body "${bodyId}". Only draft, draft revision and release control records were created; ` +
    'no business domain commands were executed and no network delivery or execution authorization is claimed.';
  return text.length > 4000 ? text.slice(0, 4000) : text;
}

export async function createDraftPublicationDraft(
  input: unknown,
  deps: CreateDraftDeps = {},
): Promise<CreateDraftResponse> {
  const request = validateCreateDraftRequest(input);
  const store = deps.store ?? defaultCreateDraftStore;
  const clock = deps.clock ?? systemClock;

  const key = idempotencyKey(request);
  const cached = store.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const now = clock.now();
  const completedAt = now.toISOString();
  const draftId = randomUUID();
  const draftRevisionId = randomUUID();
  const releaseControlId = randomUUID();
  const committedVersion = store.nextCommittedVersion(committedVersionScope(request));

  const response: CreateDraftResponse = {
    schemaVersion: SCHEMA_VERSION,
    receiptId: randomUUID(),
    completedAt,
    result: {
      created: [
        { kind: 'draft', id: draftId, auditCreatedAt: completedAt },
        { kind: 'draft_revision', id: draftRevisionId, auditCreatedAt: completedAt },
        { kind: 'release_control', id: releaseControlId, auditCreatedAt: completedAt },
      ],
      changed: [
        { kind: 'draft', id: draftId, committedVersion },
        { kind: 'release_control', id: releaseControlId, committedVersion },
      ],
      stage: STAGE,
      permittedExplanation: buildPermittedExplanation(request),
      businessDomainCommandsExecuted: false,
      networkDeliveryClaimed: false,
      executionAuthorizationGranted: false,
    },
  };

  store.set(key, response);
  return response;
}

/* ------------------------------------------------------------------ */
/* Handler (input validation + orchestration + error codes)            */
/* ------------------------------------------------------------------ */

export interface HandlerFailure {
  readonly ok: false;
  readonly status: number;
  readonly error: { code: ErrorCode; message: string; field?: string };
}

export interface HandlerSuccess {
  readonly ok: true;
  readonly status: 200;
  readonly body: CreateDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerFailure;

export async function handleCreateDraft(
  input: unknown,
  deps: CreateDraftDeps = {},
): Promise<HandlerResult> {
  try {
    const body = await createDraftPublicationDraft(input, deps);
    return { ok: true, status: 200, body };
  } catch (error) {
    if (error instanceof CreateDraftError) {
      const envelope: { code: ErrorCode; message: string; field?: string } = {
        code: error.code,
        message: error.message,
      };
      if (error.field !== undefined) {
        envelope.field = error.field;
      }
      return { ok: false, status: statusForCode(error.code), error: envelope };
    }
    const message = error instanceof Error ? error.message : 'unknown error';
    return {
      ok: false,
      status: 500,
      error: { code: 'INTERNAL_ERROR', message },
    };
  }
}

export const handler = handleCreateDraft;
