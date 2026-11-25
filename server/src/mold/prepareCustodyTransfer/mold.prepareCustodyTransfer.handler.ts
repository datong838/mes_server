/**
 * mold.prepareCustodyTransfer
 *
 * 冻结契约：
 *  - cloud/contracts/schemas/mold.prepareCustodyTransfer.request.schema.json
 *  - cloud/contracts/schemas/mold.prepareCustodyTransfer.response.schema.json
 *
 * 分层（同文件内）：
 *  - handler：入参校验 + 编排 + 错误码
 *  - service：意图解析 / 摘要 / 结果装配（prepare 不产生事件、不改技术资格）
 *  - repo：模具主体与回执存储（默认内存实现，可注入）
 */
import { createHash, randomUUID } from 'node:crypto';

export const WIRE_VERSION = 'u22-mold-custody.design.1' as const;
export const COMMAND_CODE = 'mold.prepareCustodyTransfer' as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMITTED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export const ERROR_CODES = {
  invalidRequest: 'MOLD_INVALID_REQUEST',
  unsupportedWireVersion: 'MOLD_UNSUPPORTED_WIRE_VERSION',
  invalidCommandCode: 'MOLD_INVALID_COMMAND_CODE',
  invalidHeader: 'MOLD_INVALID_HEADER',
  invalidPayload: 'MOLD_INVALID_PAYLOAD',
  subjectNotFound: 'MOLD_SUBJECT_NOT_FOUND',
  staleControlRevision: 'MOLD_STALE_CONTROL_REVISION',
  idempotencyConflict: 'MOLD_IDEMPOTENCY_CONFLICT',
  internal: 'MOLD_INTERNAL_ERROR',
} as const;

export type MoldCustodyErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/* ------------------------------------------------------------------ */
/* 契约类型（与冻结 schema 对齐）                                      */
/* ------------------------------------------------------------------ */

export type TransferDirection =
  | 'send_for_repair'
  | 'loan'
  | 'return_from_repair'
  | 'loan_return'
  | 'internal_move';

export type CustodyState = 'in_custody' | 'in_transit' | 'at_external_partner' | 'returned';

export interface CustodyIntent {
  direction: TransferDirection;
  fromLocationId: string | null;
  toLocationId: string | null;
  externalPartnerId: string | null;
}

export interface PrepareCustodyTransferPayload {
  expected: Record<string, unknown>;
  intent: CustodyIntent;
  maintenanceRequestId: string | null;
  maintenanceId: string | null;
  expectedReceiverEvidenceRevisionId: string;
  sourceNamespace: string;
  sourceKey: string;
}

export interface PrepareCustodyTransferRequest {
  wireVersion: typeof WIRE_VERSION;
  commandCode: typeof COMMAND_CODE;
  header: Record<string, unknown>;
  payload: PrepareCustodyTransferPayload;
}

export interface CustodyControl {
  controlRevisionId: string;
  custodyState: CustodyState;
  holderLocationId: string | null;
  holderPartnerId: string | null;
}

export interface CustodyTransfer {
  transferId: string;
  direction: TransferDirection;
  fromLocationId: string | null;
  toLocationId: string | null;
  externalPartnerId: string | null;
  transferState: 'prepared';
}

export interface PrepareCustodyTransferResult {
  moldId: string;
  subjectId: string;
  control: CustodyControl;
  transfer: CustodyTransfer;
  eventId: null;
  eventKind: null;
  financialEffect: false;
  technicalEligibilityEffect: 'unchanged';
}

export interface PrepareCustodyTransferResponse {
  wireVersion: typeof WIRE_VERSION;
  commandCode: typeof COMMAND_CODE;
  receiptId: string;
  commandRevisionId: string;
  requestDigest: string;
  committedAt: string;
  result: PrepareCustodyTransferResult;
}

/* ------------------------------------------------------------------ */
/* 结果与错误                                                          */
/* ------------------------------------------------------------------ */

export interface HandlerError {
  code: MoldCustodyErrorCode;
  message: string;
  httpStatus: number;
  details: string[];
}

export interface PrepareCustodyTransferSuccess {
  ok: true;
  response: PrepareCustodyTransferResponse;
}

export interface PrepareCustodyTransferFailure {
  ok: false;
  error: HandlerError;
}

export type PrepareCustodyTransferOutcome =
  | PrepareCustodyTransferSuccess
  | PrepareCustodyTransferFailure;

export type PrepareCustodyTransferHandler = (input: unknown) => PrepareCustodyTransferOutcome;

function fail(
  code: MoldCustodyErrorCode,
  httpStatus: number,
  message: string,
  details: string[] = [],
): PrepareCustodyTransferFailure {
  return { ok: false, error: { code, message, httpStatus, details } };
}

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface MoldSubjectRecord {
  sourceNamespace: string;
  sourceKey: string;
  moldId: string;
  subjectId: string;
  controlRevisionId: string;
  custodyState: CustodyState;
  holderLocationId: string | null;
  holderPartnerId: string | null;
}

export interface StoredReceipt {
  requestDigest: string;
  response: PrepareCustodyTransferResponse;
}

export interface MoldCustodyStore {
  findSubject(sourceNamespace: string, sourceKey: string): MoldSubjectRecord | undefined;
  findReceipt(sourceNamespace: string, sourceKey: string): StoredReceipt | undefined;
  saveReceipt(sourceNamespace: string, sourceKey: string, receipt: StoredReceipt): void;
  receiptCount(): number;
}

function sourceKeyOf(sourceNamespace: string, sourceKey: string): string {
  return `${sourceNamespace}\u0000${sourceKey}`;
}

export function createInMemoryMoldCustodyStore(
  seed: readonly MoldSubjectRecord[] = [],
): MoldCustodyStore {
  const subjects = new Map<string, MoldSubjectRecord>();
  const receipts = new Map<string, StoredReceipt>();

  for (const record of seed) {
    subjects.set(sourceKeyOf(record.sourceNamespace, record.sourceKey), { ...record });
  }

  return {
    findSubject(sourceNamespace: string, sourceKey: string): MoldSubjectRecord | undefined {
      const found = subjects.get(sourceKeyOf(sourceNamespace, sourceKey));
      return found === undefined ? undefined : { ...found };
    },
    findReceipt(sourceNamespace: string, sourceKey: string): StoredReceipt | undefined {
      return receipts.get(sourceKeyOf(sourceNamespace, sourceKey));
    },
    saveReceipt(sourceNamespace: string, sourceKey: string, receipt: StoredReceipt): void {
      receipts.set(sourceKeyOf(sourceNamespace, sourceKey), receipt);
    },
    receiptCount(): number {
      return receipts.size;
    },
  };
}

/* ------------------------------------------------------------------ */
/* 校验工具                                                            */
/* ------------------------------------------------------------------ */

type IssueSink = (path: string, message: string) => void;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

const ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'wireVersion',
  'commandCode',
  'header',
  'payload',
]);

const PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'expected',
  'intent',
  'maintenanceRequestId',
  'maintenanceId',
  'expectedReceiverEvidenceRevisionId',
  'sourceNamespace',
  'sourceKey',
]);

const INTENT_KEYS: ReadonlySet<string> = new Set([
  'direction',
  'fromLocationId',
  'toLocationId',
  'externalPartnerId',
]);

const DIRECTIONS: ReadonlySet<TransferDirection> = new Set<TransferDirection>([
  'send_for_repair',
  'loan',
  'return_from_repair',
  'loan_return',
  'internal_move',
]);

function readNullableUuid(value: unknown, path: string, push: IssueSink): string | null {
  if (value === null) return null;
  if (isUuid(value)) return value;
  push(path, 'must be a uuid string or null');
  return null;
}

function readLocationField(
  value: unknown,
  path: string,
  mustBeUuid: boolean,
  push: IssueSink,
): string | null {
  if (mustBeUuid) {
    if (isUuid(value)) return value;
    push(path, 'must be a uuid string');
    return null;
  }
  if (value !== null) {
    push(path, 'must be null for this direction');
  }
  return null;
}

function parseIntent(raw: unknown, push: IssueSink): CustodyIntent | null {
  if (!isPlainObject(raw)) {
    push('payload.intent', 'must be an object');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (!INTENT_KEYS.has(key)) push(`payload.intent.${key}`, 'unexpected property');
  }

  const directionRaw = raw.direction;
  if (typeof directionRaw !== 'string' || !DIRECTIONS.has(directionRaw as TransferDirection)) {
    push(
      'payload.intent.direction',
      'must be one of send_for_repair, loan, return_from_repair, loan_return, internal_move',
    );
    return null;
  }
  const direction = directionRaw as TransferDirection;

  const fromMustBeUuid =
    direction === 'send_for_repair' || direction === 'loan' || direction === 'internal_move';
  const toMustBeUuid =
    direction === 'return_from_repair' || direction === 'loan_return' || direction === 'internal_move';
  const partnerMustBeUuid = direction !== 'internal_move';

  const fromLocationId = readLocationField(
    raw.fromLocationId,
    'payload.intent.fromLocationId',
    fromMustBeUuid,
    push,
  );
  const toLocationId = readLocationField(
    raw.toLocationId,
    'payload.intent.toLocationId',
    toMustBeUuid,
    push,
  );
  const externalPartnerId = readLocationField(
    raw.externalPartnerId,
    'payload.intent.externalPartnerId',
    partnerMustBeUuid,
    push,
  );

  return { direction, fromLocationId, toLocationId, externalPartnerId };
}

interface ParsedPayload {
  issues: string[];
  payload: PrepareCustodyTransferPayload | null;
}

function parsePayload(raw: Record<string, unknown>): ParsedPayload {
  const issues: string[] = [];
  const push: IssueSink = (path, message) => {
    issues.push(`${path}: ${message}`);
  };

  for (const key of Object.keys(raw)) {
    if (!PAYLOAD_KEYS.has(key)) push(`payload.${key}`, 'unexpected property');
  }

  const expectedRaw = raw.expected;
  let expected: Record<string, unknown> | null = null;
  if (!isPlainObject(expectedRaw)) {
    push('payload.expected', 'must be an object');
  } else {
    expected = expectedRaw;
    const revision = expectedRaw.controlRevisionId;
    if (revision !== undefined && revision !== null && !isUuid(revision)) {
      push('payload.expected.controlRevisionId', 'must be a uuid string or null');
    }
  }

  const intent = parseIntent(raw.intent, push);

  const maintenanceRequestId = readNullableUuid(
    raw.maintenanceRequestId,
    'payload.maintenanceRequestId',
    push,
  );
  const maintenanceId = readNullableUuid(raw.maintenanceId, 'payload.maintenanceId', push);

  const evidenceRaw = raw.expectedReceiverEvidenceRevisionId;
  let expectedReceiverEvidenceRevisionId: string | null = null;
  if (isUuid(evidenceRaw)) {
    expectedReceiverEvidenceRevisionId = evidenceRaw;
  } else {
    push('payload.expectedReceiverEvidenceRevisionId', 'must be a uuid string');
  }

  const namespaceRaw = raw.sourceNamespace;
  let sourceNamespace: string | null = null;
  if (typeof namespaceRaw === 'string' && namespaceRaw.length > 0) {
    sourceNamespace = namespaceRaw;
  } else {
    push('payload.sourceNamespace', 'must be a non-empty string');
  }

  const keyRaw = raw.sourceKey;
  let sourceKey: string | null = null;
  if (typeof keyRaw === 'string' && keyRaw.length > 0) {
    sourceKey = keyRaw;
  } else {
    push('payload.sourceKey', 'must be a non-empty string');
  }

  if (intent !== null) {
    const repairDirection =
      intent.direction === 'send_for_repair' || intent.direction === 'return_from_repair';
    if (repairDirection && typeof raw.maintenanceRequestId !== 'string') {
      push(
        'payload.maintenanceRequestId',
        `must be a uuid string for direction "${intent.direction}"`,
      );
    }
    if (typeof raw.maintenanceId === 'string' && typeof raw.maintenanceRequestId !== 'string') {
      push('payload.maintenanceRequestId', 'must be a uuid string when maintenanceId is provided');
    }
  }

  if (
    issues.length > 0 ||
    expected === null ||
    intent === null ||
    expectedReceiverEvidenceRevisionId === null ||
    sourceNamespace === null ||
    sourceKey === null
  ) {
    return { issues, payload: null };
  }

  return {
    issues,
    payload: {
      expected,
      intent,
      maintenanceRequestId,
      maintenanceId,
      expectedReceiverEvidenceRevisionId,
      sourceNamespace,
      sourceKey,
    },
  };
}

/* ------------------------------------------------------------------ */
/* service 工具：稳定序列化 + 摘要 + 时间格式                          */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) {
    const items: string[] = value.map((item: unknown) => stableStringify(item));
    return `[${items.join(',')}]`;
  }
  if (isPlainObject(value)) {
    const parts: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stableStringify(item)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

export function digestRequest(input: unknown): string {
  return createHash('sha256').update(stableStringify(input), 'utf8').digest('hex');
}

export function formatCommittedAt(date: Date): string {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const head = iso.slice(0, 19);
  const millis = iso.slice(20, 23);
  const result = `${head}.${millis}000Z`;
  if (!COMMITTED_AT_PATTERN.test(result)) {
    throw new Error(`invalid committedAt formatting: ${result}`);
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* handler 层                                                          */
/* ------------------------------------------------------------------ */

interface HandlerDeps {
  store: MoldCustodyStore;
  now: () => Date;
  generateId: () => string;
}

function execute(input: unknown, deps: HandlerDeps): PrepareCustodyTransferOutcome {
  const { store, now, generateId } = deps;

  /* --- 1. 信封校验 --- */
  if (!isPlainObject(input)) {
    return fail(ERROR_CODES.invalidRequest, 400, 'request body must be a JSON object');
  }
  for (const key of Object.keys(input)) {
    if (!ENVELOPE_KEYS.has(key)) {
      return fail(ERROR_CODES.invalidRequest, 400, `unexpected top-level property "${key}"`);
    }
  }
  if (input.wireVersion !== WIRE_VERSION) {
    return fail(
      ERROR_CODES.unsupportedWireVersion,
      400,
      `unsupported wireVersion, expected "${WIRE_VERSION}"`,
      [`payload.wireVersion: received ${JSON.stringify(input.wireVersion)}`],
    );
  }
  if (input.commandCode !== COMMAND_CODE) {
    return fail(
      ERROR_CODES.invalidCommandCode,
      400,
      `unsupported commandCode, expected "${COMMAND_CODE}"`,
      [`payload.commandCode: received ${JSON.stringify(input.commandCode)}`],
    );
  }
  if (!isPlainObject(input.header)) {
    return fail(ERROR_CODES.invalidHeader, 400, 'header must be an object');
  }
  if (!isPlainObject(input.payload)) {
    return fail(ERROR_CODES.invalidPayload, 400, 'payload must be an object');
  }

  /* --- 2. payload 校验 --- */
  const parsed = parsePayload(input.payload);
  if (parsed.payload === null) {
    return fail(
      ERROR_CODES.invalidPayload,
      400,
      'payload failed contract validation',
      parsed.issues,
    );
  }
  const payload = parsed.payload;

  const requestDigest = digestRequest(input);

  /* --- 3. 幂等重放（sourceNamespace + sourceKey 为业务幂等键） --- */
  const existing = store.findReceipt(payload.sourceNamespace, payload.sourceKey);
  if (existing !== undefined) {
    if (existing.requestDigest === requestDigest) {
      return { ok: true, response: existing.response };
    }
    return fail(
      ERROR_CODES.idempotencyConflict,
      409,
      'source key already bound to a different command payload',
      [
        `payload.sourceNamespace: ${payload.sourceNamespace}`,
        `payload.sourceKey: ${payload.sourceKey}`,
        `stored.requestDigest: ${existing.requestDigest}`,
        `incoming.requestDigest: ${requestDigest}`,
      ],
    );
  }

  /* --- 4. 模具主体解析 --- */
  const subject = store.findSubject(payload.sourceNamespace, payload.sourceKey);
  if (subject === undefined) {
    return fail(
      ERROR_CODES.subjectNotFound,
      404,
      'no mold custody subject registered for the given source identity',
      [
        `payload.sourceNamespace: ${payload.sourceNamespace}`,
        `payload.sourceKey: ${payload.sourceKey}`,
      ],
    );
  }

  /* --- 5. 乐观并发校验 --- */
  const expectedRevision = payload.expected.controlRevisionId;
  if (typeof expectedRevision === 'string' && expectedRevision !== subject.controlRevisionId) {
    return fail(
      ERROR_CODES.staleControlRevision,
      409,
      'expected.controlRevisionId does not match the current control revision',
      [
        `expected.controlRevisionId: ${expectedRevision}`,
        `current.controlRevisionId: ${subject.controlRevisionId}`,
      ],
    );
  }

  /* --- 6. 装配 prepare 结果（不产生事件、无财务与技术资格影响） --- */
  const response: PrepareCustodyTransferResponse = {
    wireVersion: WIRE_VERSION,
    commandCode: COMMAND_CODE,
    receiptId: generateId(),
    commandRevisionId: generateId(),
    requestDigest,
    committedAt: formatCommittedAt(now()),
    result: {
      moldId: subject.moldId,
      subjectId: subject.subjectId,
      control: {
        controlRevisionId: subject.controlRevisionId,
        custodyState: subject.custodyState,
        holderLocationId: subject.holderLocationId,
        holderPartnerId: subject.holderPartnerId,
      },
      transfer: {
        transferId: generateId(),
        direction: payload.intent.direction,
        fromLocationId: payload.intent.fromLocationId,
        toLocationId: payload.intent.toLocationId,
        externalPartnerId: payload.intent.externalPartnerId,
        transferState: 'prepared',
      },
      eventId: null,
      eventKind: null,
      financialEffect: false,
      technicalEligibilityEffect: 'unchanged',
    },
  };

  store.saveReceipt(payload.sourceNamespace, payload.sourceKey, { requestDigest, response });
  return { ok: true, response };
}

export function createPrepareCustodyTransferHandler(
  store: MoldCustodyStore,
  options: { now?: () => Date; generateId?: () => string } = {},
): PrepareCustodyTransferHandler {
  const deps: HandlerDeps = {
    store,
    now: options.now ?? (() => new Date()),
    generateId: options.generateId ?? (() => randomUUID()),
  };

  return (input: unknown): PrepareCustodyTransferOutcome => {
    try {
      return execute(input, deps);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fail(ERROR_CODES.internal, 500, 'unexpected failure while preparing custody transfer', [
        message,
      ]);
    }
  };
}

/** 组合根：默认内存仓储实例，便于本地运行与联调。 */
export const prepareCustodyTransfer: PrepareCustodyTransferHandler =
  createPrepareCustodyTransferHandler(createInMemoryMoldCustodyStore());

export default prepareCustodyTransfer;
