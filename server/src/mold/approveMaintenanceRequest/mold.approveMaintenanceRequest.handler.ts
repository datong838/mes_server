import { createHash, randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 'u22-mold-maintenance.design.2' as const;
export const COMMAND_CODE = 'mold.approveMaintenanceRequest' as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;
const DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const INT64_MAX = 9223372036854775807n;

const MICROSECOND_TIMESTAMP_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6}Z$/;

export type ApproveMaintenanceRequestErrorCode =
  | 'MOLD_INVALID_ARGUMENT'
  | 'MOLD_IDEMPOTENCY_CONFLICT'
  | 'MOLD_NOT_FOUND'
  | 'MOLD_VERSION_CONFLICT'
  | 'MOLD_SUBJECT_MISMATCH'
  | 'MOLD_TECHNICAL_INELIGIBLE'
  | 'MOLD_REQUEST_STATE_CONFLICT'
  | 'MOLD_REQUEST_MOLD_MISMATCH';

export class ApproveMaintenanceRequestError extends Error {
  readonly code: ApproveMaintenanceRequestErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: ApproveMaintenanceRequestErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'ApproveMaintenanceRequestError';
    this.code = code;
    this.details = details;
  }
}

export interface EvidenceRef {
  schemaRevisionId: string;
  documentRevisionId: string;
  digest: string;
}

export type MoldStatus = 'ready' | 'in_use' | 'repair' | 'retired';
export type MaintenanceKind = 'repair' | 'service' | 'clean';
export type MaintenanceRequestState =
  | 'draft'
  | 'submitted'
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'cancelled';

export interface MoldRecord {
  id: string;
  version: bigint;
  status: MoldStatus;
  subjectId: string;
}

export interface MaintenanceRequestRecord {
  id: string;
  version: bigint;
  moldId: string;
  requestState: MaintenanceRequestState;
  maintenanceKind: MaintenanceKind;
  plannedStartAt: string | null;
  plannedFinishAt: string | null;
  requestDocument: EvidenceRef;
  currentApprovalBindingId: string | null;
}

export interface ApproveMaintenanceRequestResponse {
  schemaVersion: typeof SCHEMA_VERSION;
  status: 'completed';
  receipt: {
    receiptId: string;
    commandCode: typeof COMMAND_CODE;
    idempotencyKey: string;
    requestDigest: string;
    completedAt: string;
    replayed: false;
  };
  result: {
    kind: 'request_approved';
    request: {
      id: string;
      version: string;
      moldId: string;
      requestState: 'approved';
      maintenanceKind: MaintenanceKind;
      plannedStartAt: string | null;
      plannedFinishAt: string | null;
      requestDocument: EvidenceRef;
      currentApprovalBindingId: string | null;
    };
    execution: null;
    mold: {
      id: string;
      version: string;
      status: MoldStatus;
      technicalEligibility: 'unchanged';
      subjectId: string;
    };
  };
}

export interface ParsedApproveMaintenanceRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  subjectId: string;
  approvalRef: string;
  authorizationPolicyRevisionId: string;
  approvalDecisionEvidence: EvidenceRef;
  dependencySnapshotId: string;
  payload: {
    moldId: string;
    moldExpectedVersion: bigint;
    requestId: string;
    requestExpectedVersion: bigint;
    maintenancePolicyRevisionId: string;
    sourceCapture: EvidenceRef;
    sourceSetDigest: string;
    sourceEvent: { namespace: string; key: string };
    requestContentDigest: string;
    planApprovalEvidence: EvidenceRef;
  };
}

type JsonObject = Record<string, unknown>;

interface StringRule {
  minLength?: number;
  maxLength?: number;
  pattern?: RegExp;
  patternLabel?: string;
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(path: string, message: string): never {
  throw new ApproveMaintenanceRequestError(
    'MOLD_INVALID_ARGUMENT',
    `${path}: ${message}`,
    { path, reason: message },
  );
}

function expectObject(value: unknown, path: string): JsonObject {
  if (!isPlainObject(value)) {
    invalid(path, 'must be an object');
  }
  return value;
}

function readString(obj: JsonObject, key: string, path: string, rule: StringRule = {}): string {
  const value = obj[key];
  if (typeof value !== 'string') {
    invalid(path, 'must be a string');
  }
  if (rule.minLength !== undefined && value.length < rule.minLength) {
    invalid(path, `must have at least ${rule.minLength} character(s)`);
  }
  if (rule.maxLength !== undefined && value.length > rule.maxLength) {
    invalid(path, `must have at most ${rule.maxLength} character(s)`);
  }
  if (rule.pattern && !rule.pattern.test(value)) {
    invalid(path, `must match ${rule.patternLabel ?? rule.pattern.source}`);
  }
  return value;
}

function readVersion(obj: JsonObject, key: string, path: string): bigint {
  const raw = readString(obj, key, path, {
    pattern: VERSION_PATTERN,
    patternLabel: 'a positive integer string without leading zeroes',
  });
  const parsed = BigInt(raw);
  if (parsed > INT64_MAX) {
    invalid(path, 'must not exceed 9223372036854775807');
  }
  return parsed;
}

function readEvidence(obj: JsonObject, key: string, path: string): EvidenceRef {
  const node = expectObject(obj[key], path);
  return {
    schemaRevisionId: readString(node, 'schemaRevisionId', `${path}.schemaRevisionId`, {
      pattern: UUID_PATTERN,
      patternLabel: 'uuid',
    }),
    documentRevisionId: readString(node, 'documentRevisionId', `${path}.documentRevisionId`, {
      pattern: UUID_PATTERN,
      patternLabel: 'uuid',
    }),
    digest: readString(node, 'digest', `${path}.digest`, {
      pattern: SHA256_PATTERN,
      patternLabel: 'sha256 hex digest',
    }),
  };
}

function assertCalendarDate(value: string, path: string): void {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value);
  if (match === null) {
    invalid(path, 'must be a date formatted as YYYY-MM-DD');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    invalid(path, 'must be a real calendar date');
  }
}

export function parseApproveMaintenanceRequest(input: unknown): ParsedApproveMaintenanceRequest {
  const root = expectObject(input, '$');

  if (root['schemaVersion'] !== SCHEMA_VERSION) {
    invalid('$.schemaVersion', `must equal ${SCHEMA_VERSION}`);
  }

  const idempotencyKey = readString(root, 'idempotencyKey', '$.idempotencyKey', {
    minLength: 1,
    maxLength: 128,
  });
  const businessDate = readString(root, 'businessDate', '$.businessDate', {
    pattern: DATE_PATTERN,
    patternLabel: 'date (YYYY-MM-DD)',
  });
  assertCalendarDate(businessDate, '$.businessDate');
  const reason = readString(root, 'reason', '$.reason', { minLength: 1, maxLength: 2000 });
  const subjectId = readString(root, 'subjectId', '$.subjectId', {
    pattern: UUID_PATTERN,
    patternLabel: 'uuid',
  });
  const approvalRef = readString(root, 'approvalRef', '$.approvalRef', {
    pattern: UUID_PATTERN,
    patternLabel: 'uuid',
  });
  const authorizationPolicyRevisionId = readString(
    root,
    'authorizationPolicyRevisionId',
    '$.authorizationPolicyRevisionId',
    { pattern: UUID_PATTERN, patternLabel: 'uuid' },
  );
  const approvalDecisionEvidence = readEvidence(
    root,
    'approvalDecisionEvidence',
    '$.approvalDecisionEvidence',
  );
  const dependencySnapshotId = readString(root, 'dependencySnapshotId', '$.dependencySnapshotId', {
    pattern: UUID_PATTERN,
    patternLabel: 'uuid',
  });

  const payload = expectObject(root['payload'], '$.payload');

  const moldNode = expectObject(payload['mold'], '$.payload.mold');
  const moldId = readString(moldNode, 'id', '$.payload.mold.id', {
    pattern: UUID_PATTERN,
    patternLabel: 'uuid',
  });
  const moldExpectedVersion = readVersion(
    moldNode,
    'expectedVersion',
    '$.payload.mold.expectedVersion',
  );

  const requestNode = expectObject(payload['request'], '$.payload.request');
  const requestId = readString(requestNode, 'id', '$.payload.request.id', {
    pattern: UUID_PATTERN,
    patternLabel: 'uuid',
  });
  const requestExpectedVersion = readVersion(
    requestNode,
    'expectedVersion',
    '$.payload.request.expectedVersion',
  );

  const maintenancePolicyRevisionId = readString(
    payload,
    'maintenancePolicyRevisionId',
    '$.payload.maintenancePolicyRevisionId',
    { pattern: UUID_PATTERN, patternLabel: 'uuid' },
  );
  const sourceCapture = readEvidence(payload, 'sourceCapture', '$.payload.sourceCapture');
  const sourceSetDigest = readString(payload, 'sourceSetDigest', '$.payload.sourceSetDigest', {
    pattern: SHA256_PATTERN,
    patternLabel: 'sha256 hex digest',
  });
  const sourceEventNode = expectObject(payload['sourceEvent'], '$.payload.sourceEvent');
  const sourceEvent = {
    namespace: readString(sourceEventNode, 'namespace', '$.payload.sourceEvent.namespace', {
      minLength: 1,
      maxLength: 64,
    }),
    key: readString(sourceEventNode, 'key', '$.payload.sourceEvent.key', {
      minLength: 1,
      maxLength: 128,
    }),
  };
  const requestContentDigest = readString(
    payload,
    'requestContentDigest',
    '$.payload.requestContentDigest',
    { pattern: SHA256_PATTERN, patternLabel: 'sha256 hex digest' },
  );
  const planApprovalEvidence = readEvidence(
    payload,
    'planApprovalEvidence',
    '$.payload.planApprovalEvidence',
  );

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    subjectId,
    approvalRef,
    authorizationPolicyRevisionId,
    approvalDecisionEvidence,
    dependencySnapshotId,
    payload: {
      moldId,
      moldExpectedVersion,
      requestId,
      requestExpectedVersion,
      maintenancePolicyRevisionId,
      sourceCapture,
      sourceSetDigest,
      sourceEvent,
      requestContentDigest,
      planApprovalEvidence,
    },
  };
}

function canonicalize(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  throw new ApproveMaintenanceRequestError(
    'MOLD_INVALID_ARGUMENT',
    'request contains a value that cannot be canonicalised',
  );
}

export function computeRequestDigest(input: unknown): string {
  return createHash('sha256').update(canonicalize(input), 'utf8').digest('hex');
}

function formatMicrosecondTimestamp(date: Date): string {
  const iso = date.toISOString();
  const formatted = iso.replace(/\.(\d{3})Z$/, (_match, milliseconds: string) => {
    return `.${milliseconds}000Z`;
  });
  if (!MICROSECOND_TIMESTAMP_PATTERN.test(formatted)) {
    throw new ApproveMaintenanceRequestError(
      'MOLD_INVALID_ARGUMENT',
      'clock produced an unsupported timestamp',
    );
  }
  return formatted;
}

export interface IdempotencyEntry {
  requestDigest: string;
  response: ApproveMaintenanceRequestResponse;
}

/**
 * 存储端口（M3 a-02，2026-11-29）。
 *
 * 原 deps 直接写死两个「具体类 + 同步方法」：没有接口可注入，PG 化只能改 handler。
 * 抽成异步端口后生产注入通用 adapter；内存实现保留，行为不变。
 */
export interface ApproveIdempotencyStore {
  get(key: string): Promise<IdempotencyEntry | undefined>;
  set(key: string, entry: IdempotencyEntry): Promise<void>;
  readonly size: number;
}

export interface ApproveMoldStore {
  getMold(id: string): Promise<MoldRecord | undefined>;
  getRequest(id: string): Promise<MaintenanceRequestRecord | undefined>;
  saveMold(record: MoldRecord): Promise<void>;
  saveRequest(record: MaintenanceRequestRecord): Promise<void>;
}

export class InMemoryIdempotencyStore implements ApproveIdempotencyStore {
  private readonly entries = new Map<string, IdempotencyEntry>();

  async get(key: string): Promise<IdempotencyEntry | undefined> {
    return this.entries.get(key);
  }

  async set(key: string, entry: IdempotencyEntry): Promise<void> {
    this.entries.set(key, entry);
  }

  get size(): number {
    return this.entries.size;
  }
}

export class InMemoryMoldRepository implements ApproveMoldStore {
  private readonly molds = new Map<string, MoldRecord>();
  private readonly requests = new Map<string, MaintenanceRequestRecord>();

  seedMold(record: MoldRecord): void {
    this.molds.set(record.id, { ...record });
  }

  seedRequest(record: MaintenanceRequestRecord): void {
    this.requests.set(record.id, {
      ...record,
      requestDocument: { ...record.requestDocument },
    });
  }

  async getMold(id: string): Promise<MoldRecord | undefined> {
    const record = this.molds.get(id);
    return record === undefined ? undefined : { ...record };
  }

  async getRequest(id: string): Promise<MaintenanceRequestRecord | undefined> {
    const record = this.requests.get(id);
    if (record === undefined) {
      return undefined;
    }
    return { ...record, requestDocument: { ...record.requestDocument } };
  }

  async saveMold(record: MoldRecord): Promise<void> {
    this.molds.set(record.id, { ...record });
  }

  async saveRequest(record: MaintenanceRequestRecord): Promise<void> {
    this.requests.set(record.id, { ...record, requestDocument: { ...record.requestDocument } });
  }
}

export interface ApproveMaintenanceRequestDeps {
  repo?: ApproveMoldStore;
  idempotency?: ApproveIdempotencyStore;
  now?: () => Date;
  generateId?: () => string;
}

export interface ApproveMaintenanceRequestHandler {
  readonly repo: ApproveMoldStore;
  readonly idempotency: ApproveIdempotencyStore;
  handle(input: unknown): Promise<ApproveMaintenanceRequestResponse>;
}

const APPROVABLE_REQUEST_STATES: ReadonlyArray<MaintenanceRequestState> = [
  'submitted',
  'pending_approval',
];

function cloneResponse(
  response: ApproveMaintenanceRequestResponse,
): ApproveMaintenanceRequestResponse {
  return JSON.parse(JSON.stringify(response)) as ApproveMaintenanceRequestResponse;
}

export function createApproveMaintenanceRequestHandler(
  deps: ApproveMaintenanceRequestDeps = {},
): ApproveMaintenanceRequestHandler {
  const repo = deps.repo ?? new InMemoryMoldRepository();
  const idempotency = deps.idempotency ?? new InMemoryIdempotencyStore();
  const now = deps.now ?? (() => new Date());
  const generateId = deps.generateId ?? (() => randomUUID());

  return {
    repo,
    idempotency,
    async handle(input: unknown): Promise<ApproveMaintenanceRequestResponse> {
      const parsed = parseApproveMaintenanceRequest(input);
      const requestDigest = computeRequestDigest(input);

      const existing = await idempotency.get(parsed.idempotencyKey);
      if (existing !== undefined) {
        if (existing.requestDigest !== requestDigest) {
          throw new ApproveMaintenanceRequestError(
            'MOLD_IDEMPOTENCY_CONFLICT',
            'idempotency key was already used with a different request payload',
            { idempotencyKey: parsed.idempotencyKey },
          );
        }
        return cloneResponse(existing.response);
      }

      const mold = await repo.getMold(parsed.payload.moldId);
      if (mold === undefined) {
        throw new ApproveMaintenanceRequestError('MOLD_NOT_FOUND', 'mold does not exist', {
          moldId: parsed.payload.moldId,
        });
      }

      const request = await repo.getRequest(parsed.payload.requestId);
      if (request === undefined) {
        throw new ApproveMaintenanceRequestError(
          'MOLD_NOT_FOUND',
          'maintenance request does not exist',
          { requestId: parsed.payload.requestId },
        );
      }

      if (request.moldId !== mold.id) {
        throw new ApproveMaintenanceRequestError(
          'MOLD_REQUEST_MOLD_MISMATCH',
          'maintenance request does not belong to the given mold',
          { moldId: mold.id, requestId: request.id, requestMoldId: request.moldId },
        );
      }

      if (!APPROVABLE_REQUEST_STATES.includes(request.requestState)) {
        throw new ApproveMaintenanceRequestError(
          'MOLD_REQUEST_STATE_CONFLICT',
          'maintenance request is not awaiting approval',
          { requestId: request.id, requestState: request.requestState },
        );
      }

      if (mold.status === 'retired') {
        throw new ApproveMaintenanceRequestError(
          'MOLD_TECHNICAL_INELIGIBLE',
          'retired mold is not technically eligible for maintenance',
          { moldId: mold.id, status: mold.status },
        );
      }

      if (mold.subjectId !== parsed.subjectId) {
        throw new ApproveMaintenanceRequestError(
          'MOLD_SUBJECT_MISMATCH',
          'subjectId does not match the mold business subject',
          { moldId: mold.id, expectedSubjectId: mold.subjectId },
        );
      }

      if (mold.version !== parsed.payload.moldExpectedVersion) {
        throw new ApproveMaintenanceRequestError(
          'MOLD_VERSION_CONFLICT',
          'mold version does not match expectedVersion',
          {
            moldId: mold.id,
            currentVersion: mold.version.toString(),
            expectedVersion: parsed.payload.moldExpectedVersion.toString(),
          },
        );
      }

      if (request.version !== parsed.payload.requestExpectedVersion) {
        throw new ApproveMaintenanceRequestError(
          'MOLD_VERSION_CONFLICT',
          'maintenance request version does not match expectedVersion',
          {
            requestId: request.id,
            currentVersion: request.version.toString(),
            expectedVersion: parsed.payload.requestExpectedVersion.toString(),
          },
        );
      }

      const completedAt = formatMicrosecondTimestamp(now());
      const receiptId = generateId();

      const nextMold: MoldRecord = {
        ...mold,
        version: mold.version + 1n,
        status: 'repair',
      };

      const nextRequest: MaintenanceRequestRecord = {
        ...request,
        version: request.version + 1n,
        requestState: 'approved',
        currentApprovalBindingId: parsed.approvalRef,
      };

      await repo.saveMold(nextMold);
      await repo.saveRequest(nextRequest);

      const response: ApproveMaintenanceRequestResponse = {
        schemaVersion: SCHEMA_VERSION,
        status: 'completed',
        receipt: {
          receiptId,
          commandCode: COMMAND_CODE,
          idempotencyKey: parsed.idempotencyKey,
          requestDigest,
          completedAt,
          replayed: false,
        },
        result: {
          kind: 'request_approved',
          request: {
            id: nextRequest.id,
            version: nextRequest.version.toString(),
            moldId: nextRequest.moldId,
            requestState: 'approved',
            maintenanceKind: nextRequest.maintenanceKind,
            plannedStartAt: nextRequest.plannedStartAt,
            plannedFinishAt: nextRequest.plannedFinishAt,
            requestDocument: { ...nextRequest.requestDocument },
            currentApprovalBindingId: nextRequest.currentApprovalBindingId,
          },
          execution: null,
          mold: {
            id: nextMold.id,
            version: nextMold.version.toString(),
            status: nextMold.status,
            technicalEligibility: 'unchanged',
            subjectId: nextMold.subjectId,
          },
        },
      };

      idempotency.set(parsed.idempotencyKey, {
        requestDigest,
        response: cloneResponse(response),
      });

      return response;
    },
  };
}
