import { createHash, randomUUID } from 'node:crypto';

/**
 * quality.prepareConsumerSelection
 *
 * Handler + service + repo for the frozen contract
 * `quality.prepareConsumerSelection.request/response.schema.json`
 * (schemaVersion `u21-quality-selection-prepare.1`).
 *
 * Layout (kept in one file on purpose):
 *  - validation  -> maps raw HTTP body to a narrowed, immutable input object
 *  - service     -> idempotency resolution + draft selection preparation
 *  - repo        -> in-memory execution store (idempotencyKey -> stored response)
 */

export const COMMAND_CODE = 'quality.prepareConsumerSelection' as const;
export const REQUEST_SCHEMA_VERSION = 'u21-quality-selection-prepare.1' as const;
export const TARGET_REQUEST_SCHEMA_VERSION = 'u21-quality-scope-caller.1' as const;
export const SUPPORTED_TARGET_COMMAND_CODE = 'inventory.moveLocation' as const;
export const RESULT_KIND = 'quality_selection_prepared' as const;
export const DRAFT_TYPE = 'quality_consumption_selection' as const;

const MAX_BIGINT_DECIMAL = '9223372036854775807';
const INITIAL_DRAFT_VERSION = '1';
const MAX_LINES = 100;

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/;

const REQUEST_ROOT_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'payload',
];

const TARGET_REQUEST_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
];

const LINE_KNOWN_KEYS: readonly string[] = [
  'clientLineKey',
  'dimensionGroupId',
  'sourceParentBalance',
  'sourceDimensionBalance',
];

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_TARGET_COMMAND'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'INTERNAL_ERROR';

export interface ApiError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ApiError };

export interface PreparedSelectionBalance {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface PreparedSelectionLine {
  readonly clientLineKey: string;
  readonly dimensionGroupId: string;
  readonly sourceParentBalance: PreparedSelectionBalance;
  readonly sourceDimensionBalance: PreparedSelectionBalance;
}

export interface PreparedSelectionTargetRequest {
  readonly schemaVersion: typeof TARGET_REQUEST_SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef: string;
  readonly dependencySnapshotId: string;
  readonly payload: {
    readonly policyRevisionId: string;
    readonly occurredAt: string;
    readonly lines: readonly PreparedSelectionLine[];
  };
}

export interface PrepareConsumerSelectionRequest {
  readonly schemaVersion: typeof REQUEST_SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: {
    readonly targetCommandCode: typeof SUPPORTED_TARGET_COMMAND_CODE;
    readonly targetCommandRevisionId: string;
    readonly targetRequest: PreparedSelectionTargetRequest;
  };
}

export interface PreparedSelectionRevisionRef {
  readonly kind: 'cas';
  readonly committedVersion: string;
}

export interface PreparedSelectionAffectedObject {
  readonly objectType: 'domain_draft';
  readonly objectId: string;
  readonly revisionRef: PreparedSelectionRevisionRef;
}

export interface PrepareConsumerSelectionReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly completedAt: string;
  readonly resultKind: typeof RESULT_KIND;
  readonly replayed: boolean;
  readonly affectedObjects: readonly PreparedSelectionAffectedObject[];
}

export interface PrepareConsumerSelectionResult {
  readonly draftType: typeof DRAFT_TYPE;
  readonly draftId: string;
  readonly draftRevisionId: string;
  readonly draftVersion: string;
  readonly draftContentDigest: string;
}

export interface PrepareConsumerSelectionResponse {
  readonly status: 'completed';
  readonly receipt: PrepareConsumerSelectionReceipt;
  readonly result: PrepareConsumerSelectionResult;
}

/* ------------------------------------------------------------------ */
/* validation                                                          */
/* ------------------------------------------------------------------ */

class ValidationError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
    this.details = details;
  }
}

function fail(field: string, message: string): never {
  throw new ValidationError('INVALID_ARGUMENT', `${field}: ${message}`, { field });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    fail(field, 'must be an object');
  }
  return value;
}

function requireString(value: unknown, field: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    fail(field, 'must be a string');
  }
  if (value.length < minLength) {
    fail(field, `must have length >= ${minLength}`);
  }
  if (value.length > maxLength) {
    fail(field, `must have length <= ${maxLength}`);
  }
  return value;
}

function requireUuid(value: unknown, field: string): string {
  const raw = requireString(value, field, 1, 64);
  if (!UUID_PATTERN.test(raw)) {
    fail(field, 'must be a uuid');
  }
  return raw;
}

function requireDate(value: unknown, field: string): string {
  const raw = requireString(value, field, 10, 10);
  const match = DATE_PATTERN.exec(raw);
  if (match === null) {
    fail(field, 'must be an ISO calendar date (YYYY-MM-DD)');
  }
  const year = Number.parseInt(match[1] ?? '', 10);
  const month = Number.parseInt(match[2] ?? '', 10);
  const day = Number.parseInt(match[3] ?? '', 10);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    fail(field, 'must be a real calendar date');
  }
  return raw;
}

function requireDateTime(value: unknown, field: string): string {
  const raw = requireString(value, field, 20, 40);
  if (!DATE_TIME_PATTERN.test(raw)) {
    fail(field, 'must be an ISO date-time with an explicit timezone');
  }
  if (Number.isNaN(Date.parse(raw))) {
    fail(field, 'must be a parsable date-time');
  }
  return raw;
}

function requirePositiveBigintString(value: unknown, field: string): string {
  const raw = requireString(value, field, 1, 19);
  if (!POSITIVE_INTEGER_PATTERN.test(raw)) {
    fail(field, 'must be a positive decimal integer string without leading zeros');
  }
  if (raw.length > MAX_BIGINT_DECIMAL.length) {
    fail(field, `must fit into a signed 64-bit integer (<= ${MAX_BIGINT_DECIMAL})`);
  }
  if (raw.length === MAX_BIGINT_DECIMAL.length && raw > MAX_BIGINT_DECIMAL) {
    fail(field, `must fit into a signed 64-bit integer (<= ${MAX_BIGINT_DECIMAL})`);
  }
  return raw;
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(`${field}.${key}`, 'is not allowed by the frozen schema (additionalProperties: false)');
    }
  }
}

function requireBalance(value: unknown, field: string): PreparedSelectionBalance {
  const raw = requireObject(value, field);
  return {
    id: requireUuid(raw['id'], `${field}.id`),
    expectedVersion: requirePositiveBigintString(raw['expectedVersion'], `${field}.expectedVersion`),
  };
}

function isBalanceLike(value: unknown): boolean {
  return isRecord(value) && 'id' in value && 'expectedVersion' in value;
}

function requireLine(value: unknown, field: string): PreparedSelectionLine {
  const raw = requireObject(value, field);
  const clientLineKey = requireString(raw['clientLineKey'], `${field}.clientLineKey`, 1, 128);
  const dimensionGroupId = requireUuid(raw['dimensionGroupId'], `${field}.dimensionGroupId`);
  const sourceParentBalance = requireBalance(raw['sourceParentBalance'], `${field}.sourceParentBalance`);
  const sourceDimensionBalance = requireBalance(
    raw['sourceDimensionBalance'],
    `${field}.sourceDimensionBalance`,
  );

  // Rows may carry additional balance-shaped references (e.g. target side). Any
  // property that looks like a CAS balance is validated with the same rules.
  for (const [key, child] of Object.entries(raw)) {
    if (LINE_KNOWN_KEYS.includes(key)) {
      continue;
    }
    if (isBalanceLike(child)) {
      requireBalance(child, `${field}.${key}`);
    }
  }

  return { clientLineKey, dimensionGroupId, sourceParentBalance, sourceDimensionBalance };
}

function requireTargetRequest(value: unknown, field: string): PreparedSelectionTargetRequest {
  const raw = requireObject(value, field);
  rejectUnknownKeys(raw, TARGET_REQUEST_KEYS, field);

  const schemaVersion = requireString(raw['schemaVersion'], `${field}.schemaVersion`, 1, 128);
  if (schemaVersion !== TARGET_REQUEST_SCHEMA_VERSION) {
    fail(`${field}.schemaVersion`, `must equal "${TARGET_REQUEST_SCHEMA_VERSION}"`);
  }

  const idempotencyKey = requireString(raw['idempotencyKey'], `${field}.idempotencyKey`, 1, 128);
  const businessDate = requireDate(raw['businessDate'], `${field}.businessDate`);
  const reason = requireString(raw['reason'], `${field}.reason`, 1, 2000);
  const approvalRef = requireUuid(raw['approvalRef'], `${field}.approvalRef`);
  const dependencySnapshotId = requireUuid(raw['dependencySnapshotId'], `${field}.dependencySnapshotId`);

  const payload = requireObject(raw['payload'], `${field}.payload`);
  const policyRevisionId = requireUuid(payload['policyRevisionId'], `${field}.payload.policyRevisionId`);
  const occurredAt = requireDateTime(payload['occurredAt'], `${field}.payload.occurredAt`);

  const rawLines = payload['lines'];
  if (!Array.isArray(rawLines)) {
    fail(`${field}.payload.lines`, 'must be an array');
  }
  if (rawLines.length < 1) {
    fail(`${field}.payload.lines`, 'must contain at least 1 line');
  }
  if (rawLines.length > MAX_LINES) {
    fail(`${field}.payload.lines`, `must contain at most ${MAX_LINES} lines`);
  }

  const lines: PreparedSelectionLine[] = rawLines.map((line: unknown, index: number) =>
    requireLine(line, `${field}.payload.lines[${index}]`),
  );

  const seenKeys = new Set<string>();
  for (const line of lines) {
    if (seenKeys.has(line.clientLineKey)) {
      fail(`${field}.payload.lines`, `duplicate clientLineKey "${line.clientLineKey}"`);
    }
    seenKeys.add(line.clientLineKey);
  }

  return {
    schemaVersion: TARGET_REQUEST_SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    approvalRef,
    dependencySnapshotId,
    payload: { policyRevisionId, occurredAt, lines },
  };
}

export function validateRequest(rawInput: unknown): PrepareConsumerSelectionRequest {
  const root = requireObject(rawInput, 'request');
  rejectUnknownKeys(root, REQUEST_ROOT_KEYS, 'request');

  const schemaVersion = requireString(root['schemaVersion'], 'schemaVersion', 1, 128);
  if (schemaVersion !== REQUEST_SCHEMA_VERSION) {
    fail('schemaVersion', `must equal "${REQUEST_SCHEMA_VERSION}"`);
  }

  const idempotencyKey = requireString(root['idempotencyKey'], 'idempotencyKey', 1, 128);
  const businessDate = requireDate(root['businessDate'], 'businessDate');
  const reason = requireString(root['reason'], 'reason', 1, 2000);

  const payload = requireObject(root['payload'], 'payload');
  const targetCommandCode = requireString(
    payload['targetCommandCode'],
    'payload.targetCommandCode',
    1,
    128,
  );
  if (targetCommandCode !== SUPPORTED_TARGET_COMMAND_CODE) {
    throw new ValidationError(
      'UNSUPPORTED_TARGET_COMMAND',
      `payload.targetCommandCode: unsupported target command "${targetCommandCode}"`,
      { field: 'payload.targetCommandCode', targetCommandCode },
    );
  }

  const targetCommandRevisionId = requireUuid(
    payload['targetCommandRevisionId'],
    'payload.targetCommandRevisionId',
  );
  const targetRequest = requireTargetRequest(payload['targetRequest'], 'payload.targetRequest');

  return {
    schemaVersion: REQUEST_SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: { targetCommandCode: SUPPORTED_TARGET_COMMAND_CODE, targetCommandRevisionId, targetRequest },
  };
}

/* ------------------------------------------------------------------ */
/* repo                                                                */
/* ------------------------------------------------------------------ */

export interface StoredExecution {
  readonly requestDigest: string;
  readonly response: PrepareConsumerSelectionResponse;
}

export interface SelectionExecutionRepository {
  find(idempotencyKey: string): StoredExecution | undefined;
  save(idempotencyKey: string, execution: StoredExecution): void;
}

export class InMemorySelectionExecutionRepository implements SelectionExecutionRepository {
  private readonly store = new Map<string, StoredExecution>();

  find(idempotencyKey: string): StoredExecution | undefined {
    return this.store.get(idempotencyKey);
  }

  save(idempotencyKey: string, execution: StoredExecution): void {
    this.store.set(idempotencyKey, execution);
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}

/* ------------------------------------------------------------------ */
/* service / handler                                                   */
/* ------------------------------------------------------------------ */

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function formatCompletedAt(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new Error('clock returned an invalid Date instance');
  }
  const iso = date.toISOString(); // 2024-05-01T10:00:00.000Z
  return `${iso.slice(0, -1)}000Z`; // -> microsecond precision, 6 fraction digits
}

function digestRequest(input: PrepareConsumerSelectionRequest): string {
  const canonical = JSON.stringify({
    schemaVersion: input.schemaVersion,
    idempotencyKey: input.idempotencyKey,
    businessDate: input.businessDate,
    reason: input.reason,
    payload: {
      targetCommandCode: input.payload.targetCommandCode,
      targetCommandRevisionId: input.payload.targetCommandRevisionId,
      targetRequest: {
        schemaVersion: input.payload.targetRequest.schemaVersion,
        idempotencyKey: input.payload.targetRequest.idempotencyKey,
        businessDate: input.payload.targetRequest.businessDate,
        reason: input.payload.targetRequest.reason,
        approvalRef: input.payload.targetRequest.approvalRef,
        dependencySnapshotId: input.payload.targetRequest.dependencySnapshotId,
        payload: {
          policyRevisionId: input.payload.targetRequest.payload.policyRevisionId,
          occurredAt: input.payload.targetRequest.payload.occurredAt,
          lines: input.payload.targetRequest.payload.lines.map((line) => ({
            clientLineKey: line.clientLineKey,
            dimensionGroupId: line.dimensionGroupId,
            sourceParentBalance: {
              id: line.sourceParentBalance.id,
              expectedVersion: line.sourceParentBalance.expectedVersion,
            },
            sourceDimensionBalance: {
              id: line.sourceDimensionBalance.id,
              expectedVersion: line.sourceDimensionBalance.expectedVersion,
            },
          })),
        },
      },
    },
  });
  return sha256Hex(canonical);
}

interface BuildContext {
  readonly clock: () => Date;
  readonly generateId: () => string;
  readonly requestDigest: string;
}

function buildDraftContentDigest(
  input: PrepareConsumerSelectionRequest,
  requestDigest: string,
): string {
  const content = JSON.stringify({
    draftType: DRAFT_TYPE,
    requestDigest,
    businessDate: input.businessDate,
    approvalRef: input.payload.targetRequest.approvalRef,
    dependencySnapshotId: input.payload.targetRequest.dependencySnapshotId,
    policyRevisionId: input.payload.targetRequest.payload.policyRevisionId,
    occurredAt: input.payload.targetRequest.payload.occurredAt,
    lines: input.payload.targetRequest.payload.lines.map((line) => ({
      clientLineKey: line.clientLineKey,
      dimensionGroupId: line.dimensionGroupId,
      sourceParentBalance: `${line.sourceParentBalance.id}@${line.sourceParentBalance.expectedVersion}`,
      sourceDimensionBalance: `${line.sourceDimensionBalance.id}@${line.sourceDimensionBalance.expectedVersion}`,
    })),
  });
  return sha256Hex(content);
}

function buildResponse(
  input: PrepareConsumerSelectionRequest,
  context: BuildContext,
): PrepareConsumerSelectionResponse {
  const receiptId = context.generateId();
  const draftId = context.generateId();
  const draftRevisionId = context.generateId();
  const committedVersion = INITIAL_DRAFT_VERSION;
  const draftContentDigest = buildDraftContentDigest(input, context.requestDigest);

  return {
    status: 'completed',
    receipt: {
      receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: input.idempotencyKey,
      completedAt: formatCompletedAt(context.clock()),
      resultKind: RESULT_KIND,
      replayed: false,
      affectedObjects: [
        {
          objectType: 'domain_draft',
          objectId: draftId,
          revisionRef: { kind: 'cas', committedVersion },
        },
      ],
    },
    result: {
      draftType: DRAFT_TYPE,
      draftId,
      draftRevisionId,
      draftVersion: committedVersion,
      draftContentDigest,
    },
  };
}

function toReplayResponse(response: PrepareConsumerSelectionResponse): PrepareConsumerSelectionResponse {
  return {
    status: response.status,
    receipt: { ...response.receipt, replayed: true },
    result: response.result,
  };
}

export interface PrepareConsumerSelectionDeps {
  readonly repository?: SelectionExecutionRepository;
  readonly clock?: () => Date;
  readonly generateId?: () => string;
}

export type PrepareConsumerSelectionHandler = (
  rawInput: unknown,
) => Result<PrepareConsumerSelectionResponse>;

export function createPrepareConsumerSelectionHandler(
  deps: PrepareConsumerSelectionDeps = {},
): PrepareConsumerSelectionHandler {
  const repository: SelectionExecutionRepository =
    deps.repository ?? new InMemorySelectionExecutionRepository();
  const clock: () => Date = deps.clock ?? (() => new Date());
  const generateId: () => string = deps.generateId ?? (() => randomUUID());

  return (rawInput: unknown): Result<PrepareConsumerSelectionResponse> => {
    let input: PrepareConsumerSelectionRequest;
    try {
      input = validateRequest(rawInput);
    } catch (error) {
      if (error instanceof ValidationError) {
        return { ok: false, error: { code: error.code, message: error.message, details: error.details } };
      }
      const message = error instanceof Error ? error.message : 'unknown validation failure';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }

    try {
      const requestDigest = digestRequest(input);
      const existing = repository.find(input.idempotencyKey);

      if (existing !== undefined) {
        if (existing.requestDigest !== requestDigest) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_KEY_REUSED',
              message: `idempotencyKey "${input.idempotencyKey}" was already used with a different request payload`,
              details: { field: 'idempotencyKey', idempotencyKey: input.idempotencyKey },
            },
          };
        }
        return { ok: true, value: toReplayResponse(existing.response) };
      }

      const response = buildResponse(input, { clock, generateId, requestDigest });
      repository.save(input.idempotencyKey, { requestDigest, response });
      return { ok: true, value: response };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unexpected failure';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

/** Default process-wide handler instance (in-memory execution store). */
export const prepareConsumerSelection: PrepareConsumerSelectionHandler =
  createPrepareConsumerSelectionHandler();
