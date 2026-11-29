import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'quality.measurementAttempt.reconcileUnknown' as const;
export const SCHEMA_VERSION = 'u21-physical-sampling.1' as const;

export type CommandErrorCode =
  | 'INVALID_REQUEST'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'STATE_CONFLICT'
  | 'IDEMPOTENCY_KEY_REUSED';

export interface CommandError {
  code: CommandErrorCode;
  message: string;
  details: Record<string, string>;
}

/** CAS reference used by the frozen request contract (id + expectedVersion as decimal BIGINT string). */
export interface CasRef {
  id: string;
  expectedVersion: string;
}

export interface ReconciliationApproval {
  approvalBinding: CasRef;
  dependencySnapshot?: CasRef;
}

export interface ReconcileUnknownPayload {
  attemptControl: CasRef;
  sourceInputRevisionId: string;
  actualStateOperatorId: string;
  originalExecutionKey: string;
  reconciliationApproval: ReconciliationApproval;
}

export interface ReconcileUnknownRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: ReconcileUnknownPayload;
}

export interface RevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export type AffectedObjectType =
  | 'quality_sample_piece_control'
  | 'quality_sampling_collection_control'
  | 'quality_measurement_attempt_control'
  | 'approval_command_binding';

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: RevisionRef;
}

export interface ReconcileUnknownReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'measurement_reconciled';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface ReconcileUnknownResponse {
  status: 'completed';
  receipt: ReconcileUnknownReceipt;
  result: {
    attempt: {
      attemptId: string;
      controlId: string;
      version: string;
    };
  };
}

export type ReconcileUnknownOutcome =
  | { ok: true; response: ReconcileUnknownResponse }
  | { ok: false; error: CommandError };

/* ------------------------------------------------------------------ */
/* Store (repo layer)                                                  */
/* ------------------------------------------------------------------ */

export interface AttemptControlRecord {
  id: string;
  attemptId: string;
  samplePieceControlId: string;
  version: string;
  state: 'unknown' | 'measured' | 'reconciled';
  originalExecutionKey: string;
}

export interface SamplePieceControlRecord {
  id: string;
  version: string;
  state: 'pending' | 'measured';
}

export interface ApprovalBindingRecord {
  id: string;
  version: string;
  commandCode: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  fingerprint: string;
  response: ReconcileUnknownResponse;
}

export interface ReconcileCommitPlan {
  receiptId: string;
  attemptControlId: string;
  expectedAttemptVersion: string;
  samplePieceControlId: string;
  expectedSamplePieceVersion: string;
  approvalBindingId: string;
  expectedApprovalVersion: string;
  operatorId: string;
  reason: string;
  businessDate: string;
  sourceInputRevisionId: string;
  originalExecutionKey: string;
  reconciledAt: string;
}

export interface ReconcileCommitResult {
  attemptVersion: string;
  samplePieceVersion: string;
  approvalVersion: string;
}

export class ReconcileStoreConflictError extends Error {
  readonly code: 'NOT_FOUND' | 'VERSION_CONFLICT';

  constructor(code: 'NOT_FOUND' | 'VERSION_CONFLICT', message: string) {
    super(message);
    this.name = 'ReconcileStoreConflictError';
    this.code = code;
  }
}

export interface ReconcileUnknownStore {
  getAttemptControl(id: string): Promise<AttemptControlRecord | undefined>;
  getSamplePieceControl(id: string): Promise<SamplePieceControlRecord | undefined>;
  getApprovalBinding(id: string): Promise<ApprovalBindingRecord | undefined>;
  commit(plan: ReconcileCommitPlan): Promise<ReconcileCommitResult>;
  getIdempotencyRecord(key: string): Promise<IdempotencyRecord | undefined>;
  putIdempotencyRecord(key: string, record: IdempotencyRecord): Promise<void>;
}

function incrementBigIntString(value: string): string {
  return (BigInt(value) + 1n).toString();
}

export class InMemoryReconcileUnknownStore implements ReconcileUnknownStore {
  private readonly attempts = new Map<string, AttemptControlRecord>();
  private readonly pieces = new Map<string, SamplePieceControlRecord>();
  private readonly approvals = new Map<string, ApprovalBindingRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  seedAttemptControl(record: AttemptControlRecord): void {
    this.attempts.set(record.id, { ...record });
  }

  seedSamplePieceControl(record: SamplePieceControlRecord): void {
    this.pieces.set(record.id, { ...record });
  }

  seedApprovalBinding(record: ApprovalBindingRecord): void {
    this.approvals.set(record.id, { ...record });
  }

  async getAttemptControl(id: string): Promise<AttemptControlRecord | undefined> {
    const found = this.attempts.get(id);
    return found ? { ...found } : undefined;
  }

  async getSamplePieceControl(id: string): Promise<SamplePieceControlRecord | undefined> {
    const found = this.pieces.get(id);
    return found ? { ...found } : undefined;
  }

  async getApprovalBinding(id: string): Promise<ApprovalBindingRecord | undefined> {
    const found = this.approvals.get(id);
    return found ? { ...found } : undefined;
  }

  async getIdempotencyRecord(key: string): Promise<IdempotencyRecord | undefined> {
    const found = this.idempotency.get(key);
    return found ? { ...found } : undefined;
  }

  async putIdempotencyRecord(key: string, record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(key, { ...record });
  }

  async commit(plan: ReconcileCommitPlan): Promise<ReconcileCommitResult> {
    const attempt = this.attempts.get(plan.attemptControlId);
    if (!attempt) {
      throw new ReconcileStoreConflictError(
        'NOT_FOUND',
        `measurement attempt control ${plan.attemptControlId} not found`,
      );
    }
    if (attempt.version !== plan.expectedAttemptVersion) {
      throw new ReconcileStoreConflictError(
        'VERSION_CONFLICT',
        `measurement attempt control ${plan.attemptControlId} expected version ${plan.expectedAttemptVersion} but stored version is ${attempt.version}`,
      );
    }

    const piece = this.pieces.get(plan.samplePieceControlId);
    if (!piece) {
      throw new ReconcileStoreConflictError(
        'NOT_FOUND',
        `sample piece control ${plan.samplePieceControlId} not found`,
      );
    }
    if (piece.version !== plan.expectedSamplePieceVersion) {
      throw new ReconcileStoreConflictError(
        'VERSION_CONFLICT',
        `sample piece control ${plan.samplePieceControlId} expected version ${plan.expectedSamplePieceVersion} but stored version is ${piece.version}`,
      );
    }

    const approval = this.approvals.get(plan.approvalBindingId);
    if (!approval) {
      throw new ReconcileStoreConflictError(
        'NOT_FOUND',
        `approval command binding ${plan.approvalBindingId} not found`,
      );
    }
    if (approval.version !== plan.expectedApprovalVersion) {
      throw new ReconcileStoreConflictError(
        'VERSION_CONFLICT',
        `approval command binding ${plan.approvalBindingId} expected version ${plan.expectedApprovalVersion} but stored version is ${approval.version}`,
      );
    }

    attempt.version = incrementBigIntString(attempt.version);
    attempt.state = 'reconciled';
    piece.version = incrementBigIntString(piece.version);
    piece.state = 'measured';
    approval.version = incrementBigIntString(approval.version);

    return {
      attemptVersion: attempt.version,
      samplePieceVersion: piece.version,
      approvalVersion: approval.version,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const BUSINESS_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const BIGINT_MAX = 9223372036854775807n;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function isPositiveBigIntString(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value)) {
    return false;
  }
  const parsed = BigInt(value);
  return parsed > 0n && parsed <= BIGINT_MAX;
}

function isBusinessDate(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const match = BUSINESS_DATE_PATTERN.exec(value);
  if (!match) {
    return false;
  }
  const yearPart = match[1];
  const monthPart = match[2];
  const dayPart = match[3];
  if (yearPart === undefined || monthPart === undefined || dayPart === undefined) {
    return false;
  }
  const year = Number(yearPart);
  const month = Number(monthPart);
  const day = Number(dayPart);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function formatMicroTimestamp(date: Date): string {
  const iso = date.toISOString();
  const dotIndex = iso.indexOf('.');
  if (dotIndex === -1) {
    return `${iso.slice(0, -1)}.000000Z`;
  }
  const head = iso.slice(0, dotIndex);
  const millis = iso.slice(dotIndex + 1, dotIndex + 4).padEnd(3, '0');
  return `${head}.${millis}000Z`;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([entryKey, entryValue]) => `${JSON.stringify(entryKey)}:${canonicalize(entryValue)}`)
    .join(',')}}`;
}

type ParseResult =
  | { ok: true; value: ReconcileUnknownRequest }
  | { ok: false; error: CommandError };

type CasRefParseResult =
  | { ok: true; value: CasRef }
  | { ok: false; error: CommandError };

function invalid(field: string, message: string): { ok: false; error: CommandError } {
  return { ok: false, error: { code: 'INVALID_REQUEST', message, details: { field } } };
}

function parseCasRef(value: unknown, field: string): CasRefParseResult {
  if (!isPlainObject(value)) {
    return invalid(field, 'must be an object');
  }
  if (!isUuid(value.id)) {
    return invalid(`${field}.id`, 'must be a uuid');
  }
  if (!isPositiveBigIntString(value.expectedVersion)) {
    return invalid(`${field}.expectedVersion`, 'must be a positive BIGINT decimal string');
  }
  return { ok: true, value: { id: value.id, expectedVersion: value.expectedVersion } };
}

function parseRequest(input: unknown): ParseResult {
  if (!isPlainObject(input)) {
    return invalid('$', 'request body must be a JSON object');
  }
  if (input.schemaVersion !== SCHEMA_VERSION) {
    return invalid('schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }
  if (!isBoundedString(input.idempotencyKey, 1, 128)) {
    return invalid('idempotencyKey', 'must be a string of 1..128 characters');
  }
  if (!isBusinessDate(input.businessDate)) {
    return invalid('businessDate', 'must be a valid YYYY-MM-DD date');
  }
  if (!isBoundedString(input.reason, 1, 2000)) {
    return invalid('reason', 'must be a string of 1..2000 characters');
  }

  const payload = input.payload;
  if (!isPlainObject(payload)) {
    return invalid('payload', 'must be an object');
  }

  const attemptControl = parseCasRef(payload.attemptControl, 'payload.attemptControl');
  if (!attemptControl.ok) {
    return attemptControl;
  }

  if (!isUuid(payload.sourceInputRevisionId)) {
    return invalid('payload.sourceInputRevisionId', 'must be a uuid');
  }
  if (!isUuid(payload.actualStateOperatorId)) {
    return invalid('payload.actualStateOperatorId', 'must be a uuid');
  }
  if (!isBoundedString(payload.originalExecutionKey, 1, 128)) {
    return invalid('payload.originalExecutionKey', 'must be a string of 1..128 characters');
  }

  const approval = payload.reconciliationApproval;
  if (!isPlainObject(approval)) {
    return invalid('payload.reconciliationApproval', 'must be an object');
  }
  const approvalBinding = parseCasRef(
    approval.approvalBinding,
    'payload.reconciliationApproval.approvalBinding',
  );
  if (!approvalBinding.ok) {
    return approvalBinding;
  }

  let reconciliationApproval: ReconciliationApproval;
  if (approval.dependencySnapshot === undefined) {
    reconciliationApproval = { approvalBinding: approvalBinding.value };
  } else {
    const dependencySnapshot = parseCasRef(
      approval.dependencySnapshot,
      'payload.reconciliationApproval.dependencySnapshot',
    );
    if (!dependencySnapshot.ok) {
      return dependencySnapshot;
    }
    reconciliationApproval = {
      approvalBinding: approvalBinding.value,
      dependencySnapshot: dependencySnapshot.value,
    };
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: input.idempotencyKey,
      businessDate: input.businessDate,
      reason: input.reason,
      payload: {
        attemptControl: attemptControl.value,
        sourceInputRevisionId: payload.sourceInputRevisionId,
        actualStateOperatorId: payload.actualStateOperatorId,
        originalExecutionKey: payload.originalExecutionKey,
        reconciliationApproval,
      },
    },
  };
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

export interface ReconcileUnknownHandlerDeps {
  store: ReconcileUnknownStore;
  now?: () => Date;
  newId?: () => string;
}

export type ReconcileUnknownHandler = (input: unknown) => Promise<ReconcileUnknownOutcome>;

export function createReconcileUnknownHandler(
  deps: ReconcileUnknownHandlerDeps,
): ReconcileUnknownHandler {
  const store = deps.store;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async (input: unknown): Promise<ReconcileUnknownOutcome> => {
    // 1. input validation
    const parsed = parseRequest(input);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    const request = parsed.value;
    const fingerprint = canonicalize(request);

    // 2. idempotency
    const previous = await store.getIdempotencyRecord(request.idempotencyKey);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_KEY_REUSED',
            message: `idempotencyKey "${request.idempotencyKey}" was already used with a different payload`,
            details: { field: 'idempotencyKey' },
          },
        };
      }
      return {
        ok: true,
        response: {
          status: 'completed',
          receipt: { ...previous.response.receipt, replayed: true },
          result: { attempt: { ...previous.response.result.attempt } },
        },
      };
    }

    // 3. load + validate the measurement attempt control
    const attempt = await store.getAttemptControl(request.payload.attemptControl.id);
    if (!attempt) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `measurement attempt control ${request.payload.attemptControl.id} not found`,
          details: { field: 'payload.attemptControl.id' },
        },
      };
    }
    if (attempt.version !== request.payload.attemptControl.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `measurement attempt control ${attempt.id} expected version ${request.payload.attemptControl.expectedVersion} but stored version is ${attempt.version}`,
          details: { field: 'payload.attemptControl.expectedVersion' },
        },
      };
    }
    if (attempt.state !== 'unknown') {
      return {
        ok: false,
        error: {
          code: 'STATE_CONFLICT',
          message: `measurement attempt control ${attempt.id} is in state "${attempt.state}" and cannot be reconciled`,
          details: { field: 'payload.attemptControl.id' },
        },
      };
    }
    if (attempt.originalExecutionKey !== request.payload.originalExecutionKey) {
      return {
        ok: false,
        error: {
          code: 'INVALID_REQUEST',
          message: 'originalExecutionKey does not match the execution key recorded on the attempt control',
          details: { field: 'payload.originalExecutionKey' },
        },
      };
    }

    // 4. load the sample piece control the attempt belongs to
    const piece = await store.getSamplePieceControl(attempt.samplePieceControlId);
    if (!piece) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `sample piece control ${attempt.samplePieceControlId} not found`,
          details: { field: 'payload.attemptControl.id' },
        },
      };
    }

    // 5. load the reconciliation approval binding
    const approvalRef = request.payload.reconciliationApproval.approvalBinding;
    const approval = await store.getApprovalBinding(approvalRef.id);
    if (!approval) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `approval command binding ${approvalRef.id} not found`,
          details: { field: 'payload.reconciliationApproval.approvalBinding.id' },
        },
      };
    }
    if (approval.version !== approvalRef.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `approval command binding ${approval.id} expected version ${approvalRef.expectedVersion} but stored version is ${approval.version}`,
          details: { field: 'payload.reconciliationApproval.approvalBinding.expectedVersion' },
        },
      };
    }

    // 6. commit with CAS on all three controls
    const receiptId = newId();
    const completedAt = formatMicroTimestamp(now());

    let committed: ReconcileCommitResult;
    try {
      committed = await store.commit({
        receiptId,
        attemptControlId: attempt.id,
        expectedAttemptVersion: attempt.version,
        samplePieceControlId: piece.id,
        expectedSamplePieceVersion: piece.version,
        approvalBindingId: approval.id,
        expectedApprovalVersion: approval.version,
        operatorId: request.payload.actualStateOperatorId,
        reason: request.reason,
        businessDate: request.businessDate,
        sourceInputRevisionId: request.payload.sourceInputRevisionId,
        originalExecutionKey: request.payload.originalExecutionKey,
        reconciledAt: completedAt,
      });
    } catch (error) {
      if (error instanceof ReconcileStoreConflictError) {
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            details: {
              field:
                error.code === 'NOT_FOUND'
                  ? 'payload.attemptControl.id'
                  : 'payload.attemptControl.expectedVersion',
            },
          },
        };
      }
      throw error;
    }

    // 7. build the response
    const affectedObjects: AffectedObject[] = [
      {
        objectType: 'quality_measurement_attempt_control',
        objectId: attempt.id,
        revisionRef: { kind: 'cas', committedVersion: committed.attemptVersion },
      },
      {
        objectType: 'quality_sample_piece_control',
        objectId: piece.id,
        revisionRef: { kind: 'cas', committedVersion: committed.samplePieceVersion },
      },
      {
        objectType: 'approval_command_binding',
        objectId: approval.id,
        revisionRef: { kind: 'cas', committedVersion: committed.approvalVersion },
      },
    ];

    const response: ReconcileUnknownResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: 'measurement_reconciled',
        completedAt,
        replayed: false,
        affectedObjects,
      },
      result: {
        attempt: {
          attemptId: attempt.attemptId,
          controlId: attempt.id,
          version: committed.attemptVersion,
        },
      },
    };

    await store.putIdempotencyRecord(request.idempotencyKey, {
      idempotencyKey: request.idempotencyKey,
      fingerprint,
      response,
    });

    return { ok: true, response };
  };
}
