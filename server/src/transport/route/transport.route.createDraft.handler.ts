import { createHash, randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 'u21-transport.design.1' as const;
export const CREATE_DRAFT_API_ID = 'transport.route.createDraft' as const;

export type TransportRouteCreateDraftErrorCode =
  | 'INVALID_REQUEST'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class TransportRouteCreateDraftError extends Error {
  public readonly code: TransportRouteCreateDraftErrorCode;
  public readonly details: readonly ValidationIssue[];

  public constructor(
    code: TransportRouteCreateDraftErrorCode,
    message: string,
    details: readonly ValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'TransportRouteCreateDraftError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly sourceContext: Record<string, unknown>;
  readonly body: Record<string, unknown>;
}

export interface CreateDraftResult {
  readonly draftId: string;
  readonly draftRevisionId: string;
  readonly draftVersion: string;
  readonly contentDigest: string;
  readonly state: 'draft';
  readonly formalEffect: 'none';
}

export interface CreateDraftResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly receiptId: string;
  readonly snapshotId: string;
  readonly completedAt: string;
  readonly replayed: false;
  readonly result: CreateDraftResult;
}

const REQUEST_FIELDS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'sourceContext',
  'body',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function isValidBusinessDate(value: string): boolean {
  const parts = value.split('-');
  if (parts.length !== 3) {
    return false;
  }
  const yearPart = parts[0];
  const monthPart = parts[1];
  const dayPart = parts[2];
  if (yearPart === undefined || monthPart === undefined || dayPart === undefined) {
    return false;
  }
  if (yearPart.length !== 4 || monthPart.length !== 2 || dayPart.length !== 2) {
    return false;
  }
  const year = Number(yearPart);
  const month = Number(monthPart);
  const day = Number(dayPart);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const candidate = new Date(Date.UTC(year, month - 1, day));
  return (
    candidate.getUTCFullYear() === year &&
    candidate.getUTCMonth() === month - 1 &&
    candidate.getUTCDate() === day
  );
}

function stableStringify(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TransportRouteCreateDraftError(
        'INVALID_REQUEST',
        'Request contains a non-finite number',
      );
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => stableStringify(item)).join(',') + ']';
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value).sort();
    const entries = keys.map(
      (key) => JSON.stringify(key) + ':' + stableStringify(value[key]),
    );
    return '{' + entries.join(',') + '}';
  }
  throw new TransportRouteCreateDraftError(
    'INVALID_REQUEST',
    'Request contains a non-JSON value',
  );
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function parseCreateDraftRequest(input: unknown): CreateDraftRequest {
  if (!isPlainRecord(input)) {
    throw new TransportRouteCreateDraftError('INVALID_REQUEST', 'Request body must be an object', [
      { path: '$', message: 'must be an object' },
    ]);
  }

  const issues: ValidationIssue[] = [];

  for (const key of Object.keys(input)) {
    if (!REQUEST_FIELDS.has(key)) {
      issues.push({ path: '$.' + key, message: 'is not allowed' });
    }
  }

  for (const field of REQUEST_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(input, field)) {
      issues.push({ path: '$.' + field, message: 'is required' });
    }
  }

  if (input.schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: 'must be ' + SCHEMA_VERSION });
  }

  const rawIdempotencyKey = input.idempotencyKey;
  let idempotencyKey: string | undefined;
  if (typeof rawIdempotencyKey !== 'string') {
    issues.push({ path: '$.idempotencyKey', message: 'must be a string' });
  } else {
    const length = codePointLength(rawIdempotencyKey);
    if (length < 1 || length > 128) {
      issues.push({ path: '$.idempotencyKey', message: 'length must be between 1 and 128' });
    } else {
      idempotencyKey = rawIdempotencyKey;
    }
  }

  const rawBusinessDate = input.businessDate;
  let businessDate: string | undefined;
  if (typeof rawBusinessDate !== 'string') {
    issues.push({ path: '$.businessDate', message: 'must be a date string' });
  } else if (!isValidBusinessDate(rawBusinessDate)) {
    issues.push({ path: '$.businessDate', message: 'must be a valid date in YYYY-MM-DD format' });
  } else {
    businessDate = rawBusinessDate;
  }

  const rawReason = input.reason;
  let reason: string | undefined;
  if (typeof rawReason !== 'string') {
    issues.push({ path: '$.reason', message: 'must be a string' });
  } else {
    const length = codePointLength(rawReason);
    if (length < 1 || length > 2000) {
      issues.push({ path: '$.reason', message: 'length must be between 1 and 2000' });
    } else {
      reason = rawReason;
    }
  }

  const rawSourceContext = input.sourceContext;
  let sourceContext: Record<string, unknown> | undefined;
  if (!isPlainRecord(rawSourceContext)) {
    issues.push({ path: '$.sourceContext', message: 'must be an object' });
  } else {
    sourceContext = rawSourceContext;
  }

  const rawBody = input.body;
  let body: Record<string, unknown> | undefined;
  if (!isPlainRecord(rawBody)) {
    issues.push({ path: '$.body', message: 'must be an object' });
  } else {
    body = rawBody;
  }

  if (issues.length > 0) {
    throw new TransportRouteCreateDraftError(
      'INVALID_REQUEST',
      'Invalid transport.route.createDraft request',
      issues,
    );
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: idempotencyKey as string,
    businessDate: businessDate as string,
    reason: reason as string,
    sourceContext: sourceContext as Record<string, unknown>,
    body: body as Record<string, unknown>,
  };
}

function createFingerprint(request: CreateDraftRequest): string {
  return sha256Hex(stableStringify(request));
}

function createContentDigest(request: CreateDraftRequest): string {
  return sha256Hex(
    stableStringify({
      schemaVersion: request.schemaVersion,
      businessDate: request.businessDate,
      reason: request.reason,
      sourceContext: request.sourceContext,
      body: request.body,
    }),
  );
}

export interface IdempotencyRecord {
  readonly fingerprint: string;
  readonly response: CreateDraftResponse;
}

export interface CreateDraftRepository {
  findByIdempotencyKey(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  save(idempotencyKey: string, record: IdempotencyRecord): Promise<void>;
}

function cloneResponse(response: CreateDraftResponse): CreateDraftResponse {
  return JSON.parse(JSON.stringify(response)) as CreateDraftResponse;
}

export class InMemoryCreateDraftRepository implements CreateDraftRepository {
  private readonly records = new Map<string, IdempotencyRecord>();

  public async findByIdempotencyKey(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    const record = this.records.get(idempotencyKey);
    if (record === undefined) {
      return undefined;
    }
    return {
      fingerprint: record.fingerprint,
      response: cloneResponse(record.response),
    };
  }

  public async save(idempotencyKey: string, record: IdempotencyRecord): Promise<void> {
    this.records.set(idempotencyKey, {
      fingerprint: record.fingerprint,
      response: cloneResponse(record.response),
    });
  }
}

export class TransportRouteCreateDraftHandler {
  private readonly repository: CreateDraftRepository;

  public constructor(repository: CreateDraftRepository = new InMemoryCreateDraftRepository()) {
    this.repository = repository;
  }

  public async handle(input: unknown): Promise<CreateDraftResponse> {
    const request = parseCreateDraftRequest(input);
    const fingerprint = createFingerprint(request);
    const existing = await this.repository.findByIdempotencyKey(request.idempotencyKey);

    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new TransportRouteCreateDraftError(
          'IDEMPOTENCY_CONFLICT',
          'Idempotency key was already used with a different request payload',
          [{ path: '$.idempotencyKey', message: 'conflicts with an existing request' }],
        );
      }
      return existing.response;
    }

    const contentDigest = createContentDigest(request);
    const response: CreateDraftResponse = {
      schemaVersion: SCHEMA_VERSION,
      receiptId: randomUUID(),
      snapshotId: randomUUID(),
      completedAt: new Date().toISOString(),
      replayed: false,
      result: {
        draftId: randomUUID(),
        draftRevisionId: randomUUID(),
        draftVersion: '1',
        contentDigest,
        state: 'draft',
        formalEffect: 'none',
      },
    };

    await this.repository.save(request.idempotencyKey, { fingerprint, response });
    return cloneResponse(response);
  }
}

export function createTransportRouteCreateDraftHandler(
  repository?: CreateDraftRepository,
): TransportRouteCreateDraftHandler {
  return new TransportRouteCreateDraftHandler(repository);
}

const defaultHandler = new TransportRouteCreateDraftHandler();

export async function handler(input: unknown): Promise<CreateDraftResponse> {
  return defaultHandler.handle(input);
}

export default handler;
