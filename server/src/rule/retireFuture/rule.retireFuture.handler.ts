import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'rule.retireFuture' as const;
export const SCHEMA_VERSION = 'u21-native-rule-lifecycle.2' as const;
export const RESULT_KIND = 'native_retireFuture_completed' as const;

/* ------------------------------------------------------------------ */
/* error envelope                                                     */
/* ------------------------------------------------------------------ */

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

/* ------------------------------------------------------------------ */
/* request contract (frozen schema: rule.retireFuture.request)        */
/* ------------------------------------------------------------------ */

export interface CasRef {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface RetireFuturePayload {
  readonly ruleRevision: CasRef;
  readonly ruleControl: CasRef;
  readonly contentDigest: string;
  readonly scopeDigest: string;
  readonly retireAt: string;
  readonly retirementImpactRunId: string;
  readonly governingApprovalRevision?: CasRef;
}

export interface RetireFutureRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: RetireFuturePayload;
}

/* ------------------------------------------------------------------ */
/* response contract (frozen schema: rule.retireFuture.response)      */
/* ------------------------------------------------------------------ */

export type AffectedObjectType =
  | 'business_rule_revision'
  | 'rule_revision_control'
  | 'approval_instance'
  | 'approval_step'
  | 'rule_approval_binding'
  | 'business_rule_binding';

export interface AffectedObject {
  readonly objectType: AffectedObjectType;
  readonly objectId: string;
  readonly revisionRef: { readonly kind: 'cas'; readonly committedVersion: string };
}

export interface RetireFutureReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly completedAt: string;
  readonly resultKind: typeof RESULT_KIND;
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObject[];
}

export interface RetireFutureResult {
  readonly ruleRevision: { readonly id: string; readonly rowVersion: string };
  readonly ruleControl: { readonly id: string; readonly rowVersion: string };
}

export interface RetireFutureResponse {
  readonly status: 'completed';
  readonly receipt: RetireFutureReceipt;
  readonly result: RetireFutureResult;
}

/* ------------------------------------------------------------------ */
/* repo port + in-memory adapter (data access layer)                  */
/* ------------------------------------------------------------------ */

export interface StoredIdempotencyRecord {
  readonly fingerprint: string;
  readonly response: RetireFutureResponse;
}

export type CommitFailureCode =
  | 'RULE_REVISION_NOT_FOUND'
  | 'RULE_CONTROL_NOT_FOUND'
  | 'RULE_REVISION_VERSION_CONFLICT'
  | 'RULE_CONTROL_VERSION_CONFLICT';

export type CommitResult =
  | {
      readonly ok: true;
      readonly ruleRevision: { readonly id: string; readonly rowVersion: string };
      readonly ruleControl: { readonly id: string; readonly rowVersion: string };
    }
  | { readonly ok: false; readonly code: CommitFailureCode; readonly objectId: string };

export interface RetireFutureRepo {
  getIdempotency(key: string): Promise<StoredIdempotencyRecord | undefined>;
  saveIdempotency(key: string, record: StoredIdempotencyRecord): Promise<void>;
  commitRetire(input: { readonly ruleRevision: CasRef; readonly ruleControl: CasRef }): Promise<CommitResult>;
}

export interface InMemoryRetireFutureSeed {
  readonly ruleRevisions?: ReadonlyArray<{ readonly id: string; readonly rowVersion: string }>;
  readonly ruleControls?: ReadonlyArray<{ readonly id: string; readonly rowVersion: string }>;
}

export class InMemoryRetireFutureRepo implements RetireFutureRepo {
  private readonly rules = new Map<string, bigint>();
  private readonly controls = new Map<string, bigint>();
  private readonly idempotency = new Map<string, StoredIdempotencyRecord>();

  constructor(seed: InMemoryRetireFutureSeed = {}) {
    for (const row of seed.ruleRevisions ?? []) {
      this.rules.set(row.id, BigInt(row.rowVersion));
    }
    for (const row of seed.ruleControls ?? []) {
      this.controls.set(row.id, BigInt(row.rowVersion));
    }
  }

  async getIdempotency(key: string): Promise<StoredIdempotencyRecord | undefined> {
    return this.idempotency.get(key);
  }

  async saveIdempotency(key: string, record: StoredIdempotencyRecord): Promise<void> {
    this.idempotency.set(key, record);
  }

  async commitRetire(input: { readonly ruleRevision: CasRef; readonly ruleControl: CasRef }): Promise<CommitResult> {
    const currentRevision = this.rules.get(input.ruleRevision.id);
    if (currentRevision === undefined) {
      return { ok: false, code: 'RULE_REVISION_NOT_FOUND', objectId: input.ruleRevision.id };
    }
    const currentControl = this.controls.get(input.ruleControl.id);
    if (currentControl === undefined) {
      return { ok: false, code: 'RULE_CONTROL_NOT_FOUND', objectId: input.ruleControl.id };
    }
    if (currentRevision.toString() !== input.ruleRevision.expectedVersion) {
      return { ok: false, code: 'RULE_REVISION_VERSION_CONFLICT', objectId: input.ruleRevision.id };
    }
    if (currentControl.toString() !== input.ruleControl.expectedVersion) {
      return { ok: false, code: 'RULE_CONTROL_VERSION_CONFLICT', objectId: input.ruleControl.id };
    }

    const nextRevision = currentRevision + 1n;
    const nextControl = currentControl + 1n;
    this.rules.set(input.ruleRevision.id, nextRevision);
    this.controls.set(input.ruleControl.id, nextControl);

    return {
      ok: true,
      ruleRevision: { id: input.ruleRevision.id, rowVersion: nextRevision.toString() },
      ruleControl: { id: input.ruleControl.id, rowVersion: nextControl.toString() },
    };
  }
}

/* ------------------------------------------------------------------ */
/* primitive validators                                               */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MICROS_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const INT64_MAX = 9223372036854775807n;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const MAX_REASON_LENGTH = 2000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isPositiveInt64String(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!/^[1-9][0-9]{0,18}$/.test(value)) return false;
  return BigInt(value) <= INT64_MAX;
}

function isBusinessDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day
  );
}

function isMicrosDateTime(value: unknown): value is string {
  if (typeof value !== 'string' || !MICROS_DATETIME_RE.test(value)) return false;
  const truncated = `${value.slice(0, 19)}Z`;
  return !Number.isNaN(Date.parse(truncated));
}

function formatMicrosUtc(date: Date): string {
  const iso = date.toISOString();
  const head = iso.slice(0, 19);
  const millis = iso.slice(20, 23);
  return `${head}.${millis}000Z`;
}

function canonicalStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalStringify(entry)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    const body = keys
      .map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`)
      .join(',');
    return `{${body}}`;
  }
  return JSON.stringify(value ?? null) ?? 'null';
}

/* ------------------------------------------------------------------ */
/* request validation                                                 */
/* ------------------------------------------------------------------ */

function badRequest(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return {
    ok: false,
    error: { code: 'INVALID_ARGUMENT', message, ...(details === undefined ? {} : { details }) },
  };
}

function parseCasRef(raw: unknown, path: string): HandlerResult<CasRef> {
  if (!isPlainObject(raw)) {
    return badRequest(`${path} must be an object`, { path });
  }
  const unknownKeys = Object.keys(raw).filter((key) => key !== 'id' && key !== 'expectedVersion');
  if (unknownKeys.length > 0) {
    return badRequest(`${path} has unknown field(s): ${unknownKeys.join(', ')}`, {
      path,
      fields: unknownKeys,
    });
  }
  if (!isUuid(raw.id)) {
    return badRequest(`${path}.id must be a uuid`, { path: `${path}.id` });
  }
  if (!isPositiveInt64String(raw.expectedVersion)) {
    return badRequest(`${path}.expectedVersion must be a positive BIGINT decimal string`, {
      path: `${path}.expectedVersion`,
    });
  }
  return { ok: true, value: { id: raw.id, expectedVersion: raw.expectedVersion } };
}

function parsePayload(raw: unknown): HandlerResult<RetireFuturePayload> {
  if (!isPlainObject(raw)) {
    return badRequest('payload must be an object', { path: 'payload' });
  }
  const allowed = [
    'ruleRevision',
    'ruleControl',
    'contentDigest',
    'scopeDigest',
    'retireAt',
    'retirementImpactRunId',
    'governingApprovalRevision',
  ];
  const unknownKeys = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (unknownKeys.length > 0) {
    return badRequest(`payload has unknown field(s): ${unknownKeys.join(', ')}`, {
      path: 'payload',
      fields: unknownKeys,
    });
  }

  const ruleRevision = parseCasRef(raw.ruleRevision, 'payload.ruleRevision');
  if (!ruleRevision.ok) return ruleRevision;

  const ruleControl = parseCasRef(raw.ruleControl, 'payload.ruleControl');
  if (!ruleControl.ok) return ruleControl;

  if (typeof raw.contentDigest !== 'string' || !SHA256_RE.test(raw.contentDigest)) {
    return badRequest('payload.contentDigest must be a lowercase sha256 hex string', {
      path: 'payload.contentDigest',
    });
  }
  if (typeof raw.scopeDigest !== 'string' || !SHA256_RE.test(raw.scopeDigest)) {
    return badRequest('payload.scopeDigest must be a lowercase sha256 hex string', {
      path: 'payload.scopeDigest',
    });
  }
  if (!isMicrosDateTime(raw.retireAt)) {
    return badRequest(
      'payload.retireAt must be an RFC3339 UTC timestamp with microsecond precision',
      { path: 'payload.retireAt' },
    );
  }
  if (!isUuid(raw.retirementImpactRunId)) {
    return badRequest('payload.retirementImpactRunId must be a uuid', {
      path: 'payload.retirementImpactRunId',
    });
  }

  let governingApprovalRevision: CasRef | undefined;
  if (raw.governingApprovalRevision !== undefined) {
    const parsedApproval = parseCasRef(
      raw.governingApprovalRevision,
      'payload.governingApprovalRevision',
    );
    if (!parsedApproval.ok) return parsedApproval;
    governingApprovalRevision = parsedApproval.value;
  }

  return {
    ok: true,
    value: {
      ruleRevision: ruleRevision.value,
      ruleControl: ruleControl.value,
      contentDigest: raw.contentDigest,
      scopeDigest: raw.scopeDigest,
      retireAt: raw.retireAt,
      retirementImpactRunId: raw.retirementImpactRunId,
      ...(governingApprovalRevision === undefined ? {} : { governingApprovalRevision }),
    },
  };
}

export function parseRetireFutureRequest(raw: unknown): HandlerResult<RetireFutureRequest> {
  if (!isPlainObject(raw)) {
    return badRequest('request body must be a JSON object');
  }
  const allowedTop = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'];
  const unknownTop = Object.keys(raw).filter((key) => !allowedTop.includes(key));
  if (unknownTop.length > 0) {
    return badRequest(`unknown top-level field(s): ${unknownTop.join(', ')}`, {
      fields: unknownTop,
    });
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    return badRequest(`schemaVersion must be "${SCHEMA_VERSION}"`, { field: 'schemaVersion' });
  }
  if (
    typeof raw.idempotencyKey !== 'string' ||
    raw.idempotencyKey.length < 1 ||
    raw.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
  ) {
    return badRequest(
      `idempotencyKey must be a string of 1..${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
      { field: 'idempotencyKey' },
    );
  }
  if (!isBusinessDate(raw.businessDate)) {
    return badRequest('businessDate must be a valid calendar date (YYYY-MM-DD)', {
      field: 'businessDate',
    });
  }
  if (
    typeof raw.reason !== 'string' ||
    raw.reason.length < 1 ||
    raw.reason.length > MAX_REASON_LENGTH
  ) {
    return badRequest(`reason must be a string of 1..${MAX_REASON_LENGTH} characters`, {
      field: 'reason',
    });
  }

  const payload = parsePayload(raw.payload);
  if (!payload.ok) return payload;

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: raw.idempotencyKey,
      businessDate: raw.businessDate,
      reason: raw.reason,
      payload: payload.value,
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler (validation + orchestration)                               */
/* ------------------------------------------------------------------ */

export interface RetireFutureDeps {
  readonly repo: RetireFutureRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export type RetireFutureHandler = (raw: unknown) => Promise<HandlerResult<RetireFutureResponse>>;

export function createRetireFutureHandler(deps: RetireFutureDeps): RetireFutureHandler {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function retireFuture(raw: unknown): Promise<HandlerResult<RetireFutureResponse>> {
    const parsed = parseRetireFutureRequest(raw);
    if (!parsed.ok) return parsed;
    const request = parsed.value;

    const fingerprint = canonicalStringify(request);
    const replay = await deps.repo.getIdempotency(request.idempotencyKey);
    if (replay !== undefined) {
      if (replay.fingerprint !== fingerprint) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey was already used with a different request payload',
            details: { idempotencyKey: request.idempotencyKey },
          },
        };
      }
      return {
        ok: true,
        value: {
          status: 'completed',
          receipt: { ...replay.response.receipt, replayed: true },
          result: replay.response.result,
        },
      };
    }

    const commit = await deps.repo.commitRetire({
      ruleRevision: request.payload.ruleRevision,
      ruleControl: request.payload.ruleControl,
    });
    if (!commit.ok) {
      const notFound = commit.code === 'RULE_REVISION_NOT_FOUND' || commit.code === 'RULE_CONTROL_NOT_FOUND';
      return {
        ok: false,
        error: {
          code: notFound ? 'NOT_FOUND' : 'VERSION_CONFLICT',
          message: `${commit.code}: ${commit.objectId}`,
          details: { reason: commit.code, objectId: commit.objectId },
        },
      };
    }

    const affectedObjects: AffectedObject[] = [
      {
        objectType: 'business_rule_revision',
        objectId: commit.ruleRevision.id,
        revisionRef: { kind: 'cas', committedVersion: commit.ruleRevision.rowVersion },
      },
      {
        objectType: 'rule_revision_control',
        objectId: commit.ruleControl.id,
        revisionRef: { kind: 'cas', committedVersion: commit.ruleControl.rowVersion },
      },
    ];

    const response: RetireFutureResponse = {
      status: 'completed',
      receipt: {
        receiptId: newId(),
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        completedAt: formatMicrosUtc(now()),
        resultKind: RESULT_KIND,
        replayed: false,
        affectedObjects,
      },
      result: {
        ruleRevision: { id: commit.ruleRevision.id, rowVersion: commit.ruleRevision.rowVersion },
        ruleControl: { id: commit.ruleControl.id, rowVersion: commit.ruleControl.rowVersion },
      },
    };

    await deps.repo.saveIdempotency(request.idempotencyKey, { fingerprint, response });
    return { ok: true, value: response };
  };
}
