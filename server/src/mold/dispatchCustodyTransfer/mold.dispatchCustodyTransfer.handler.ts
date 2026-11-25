/**
 * mold.dispatchCustodyTransfer —— 模具保管权转运下发。
 *
 * 单文件内分层：
 *   handler  入参校验 + 编排 + 错误码
 *   service  幂等裁决 + 响应快照构建
 *   repo     内存幂等表（requestDigest 与 transferId@transferVersion 双索引）
 *
 * 契约（只读，已冻结）：
 *   cloud/contracts/schemas/mold.dispatchCustodyTransfer.request.schema.json
 *   cloud/contracts/schemas/mold.dispatchCustodyTransfer.response.schema.json
 */
import { createHash } from 'node:crypto';

export const WIRE_VERSION = 'u22-mold-custody.design.1' as const;
export const COMMAND_CODE = 'mold.dispatchCustodyTransfer' as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSFER_VERSION_PATTERN = /^[1-9][0-9]*$/;
const TRANSFER_VERSION_MAX_DECIMAL = '9223372036854775807';

const TOP_LEVEL_KEYS: readonly string[] = ['wireVersion', 'commandCode', 'header', 'payload'];
const PAYLOAD_KEYS: readonly string[] = [
  'expected',
  'transferId',
  'transferVersion',
  'dispatch',
  'recipientRequirementEvidenceRevisionId',
];

export type JsonObject = Record<string, unknown>;

export type ErrorCode =
  | 'INVALID_REQUEST_SHAPE'
  | 'INVALID_WIRE_VERSION'
  | 'INVALID_COMMAND_CODE'
  | 'INVALID_HEADER'
  | 'INVALID_PAYLOAD'
  | 'INVALID_EXPECTED'
  | 'INVALID_TRANSFER_ID'
  | 'INVALID_TRANSFER_VERSION'
  | 'INVALID_DISPATCH'
  | 'INVALID_EVIDENCE_REVISION'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  status: number;
  message: string;
  details?: JsonObject;
}

export type CustodyPositionState = 'outbound_in_transit' | 'return_in_transit';

export type CommandControl = JsonObject & {
  position: JsonObject & { state: CustodyPositionState };
};

export type CommandTransfer = JsonObject & {
  transferId: string;
  transferVersion: string;
  transferState: 'dispatched';
  dispatchCommittedAt: string;
};

export interface CommandRequest {
  wireVersion: typeof WIRE_VERSION;
  commandCode: typeof COMMAND_CODE;
  header: JsonObject;
  payload: {
    expected: JsonObject;
    transferId: string;
    transferVersion: string;
    dispatch: JsonObject;
    recipientRequirementEvidenceRevisionId: string;
  };
}

export interface CommandResult {
  moldId: string;
  subjectId: string;
  control: CommandControl;
  transfer: CommandTransfer;
  eventId: string;
  eventKind: 'custody_dispatched';
  financialEffect: false;
  technicalEligibilityEffect: 'unchanged';
}

export interface CommandResponse {
  wireVersion: typeof WIRE_VERSION;
  commandCode: typeof COMMAND_CODE;
  receiptId: string;
  commandRevisionId: string;
  requestDigest: string;
  committedAt: string;
  result: CommandResult;
}

export interface CustodyTransferRecord {
  receiptId: string;
  commandRevisionId: string;
  requestDigest: string;
  transferId: string;
  transferVersion: string;
  committedAt: string;
  response: CommandResponse;
}

export interface CustodyTransferStore {
  findByDigest(digest: string): CustodyTransferRecord | undefined;
  findByTransfer(transferId: string, transferVersion: string): CustodyTransferRecord | undefined;
  save(record: CustodyTransferRecord): void;
}

export type HandlerResult =
  | { ok: true; response: CommandResponse; replayed: boolean }
  | { ok: false; error: HandlerError };

export interface HandlerDeps {
  readonly clock?: () => Date;
  readonly store?: CustodyTransferStore;
}

/* ------------------------------------------------------------------ repo */

export function createInMemoryCustodyTransferStore(): CustodyTransferStore {
  const byDigest = new Map<string, CustodyTransferRecord>();
  const byTransfer = new Map<string, CustodyTransferRecord>();

  const transferKey = (transferId: string, transferVersion: string): string =>
    `${transferId}@${transferVersion}`;

  return {
    findByDigest(digest: string): CustodyTransferRecord | undefined {
      return byDigest.get(digest);
    },
    findByTransfer(transferId: string, transferVersion: string): CustodyTransferRecord | undefined {
      return byTransfer.get(transferKey(transferId, transferVersion));
    },
    save(record: CustodyTransferRecord): void {
      byDigest.set(record.requestDigest, record);
      byTransfer.set(transferKey(record.transferId, record.transferVersion), record);
    },
  };
}

/* --------------------------------------------------------------- helpers */

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

export function computeRequestDigest(request: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(request))).digest('hex');
}

function derivedUuid(digest: string, label: string): string {
  const hex = createHash('sha256').update(`${digest}:${label}`).digest('hex');
  const variantNibble = ((parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variantNibble}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

function formatCommittedAt(date: Date): string {
  return date.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
}

function exceedsInt64(decimal: string): boolean {
  if (decimal.length !== TRANSFER_VERSION_MAX_DECIMAL.length) {
    return decimal.length > TRANSFER_VERSION_MAX_DECIMAL.length;
  }
  return decimal > TRANSFER_VERSION_MAX_DECIMAL;
}

function unknownKeys(source: JsonObject, allowed: readonly string[]): string[] {
  return Object.keys(source).filter((key) => !allowed.includes(key));
}

function pickUuid(value: unknown): string | undefined {
  return typeof value === 'string' && UUID_PATTERN.test(value) ? value.toLowerCase() : undefined;
}

/* ---------------------------------------------------------- validation */

type ValidationOutcome =
  | { ok: true; command: CommandRequest }
  | { ok: false; error: HandlerError };

function failure(code: ErrorCode, message: string, path: string): ValidationOutcome {
  return { ok: false, error: { code, status: 400, message, details: { path } } };
}

function validateCommand(input: unknown): ValidationOutcome {
  if (!isPlainObject(input)) {
    return failure('INVALID_REQUEST_SHAPE', 'request body must be a JSON object', '$');
  }

  const unexpectedTopLevel = unknownKeys(input, TOP_LEVEL_KEYS);
  if (unexpectedTopLevel.length > 0) {
    return failure(
      'INVALID_REQUEST_SHAPE',
      `unexpected top-level properties: ${unexpectedTopLevel.join(', ')}`,
      '$',
    );
  }

  if (input.wireVersion !== WIRE_VERSION) {
    return failure('INVALID_WIRE_VERSION', `wireVersion must be "${WIRE_VERSION}"`, '$.wireVersion');
  }

  if (input.commandCode !== COMMAND_CODE) {
    return failure('INVALID_COMMAND_CODE', `commandCode must be "${COMMAND_CODE}"`, '$.commandCode');
  }

  const header = input.header;
  if (!isPlainObject(header) || Object.keys(header).length === 0) {
    return failure('INVALID_HEADER', 'header must be a non-empty object', '$.header');
  }

  const payload = input.payload;
  if (!isPlainObject(payload)) {
    return failure('INVALID_PAYLOAD', 'payload must be an object', '$.payload');
  }

  const unexpectedPayload = unknownKeys(payload, PAYLOAD_KEYS);
  if (unexpectedPayload.length > 0) {
    return failure(
      'INVALID_PAYLOAD',
      `unexpected payload properties: ${unexpectedPayload.join(', ')}`,
      '$.payload',
    );
  }

  const expected = payload.expected;
  if (!isPlainObject(expected) || Object.keys(expected).length === 0) {
    return failure('INVALID_EXPECTED', 'payload.expected must be a non-empty object', '$.payload.expected');
  }

  const transferIdRaw = payload.transferId;
  if (typeof transferIdRaw !== 'string' || !UUID_PATTERN.test(transferIdRaw)) {
    return failure(
      'INVALID_TRANSFER_ID',
      'payload.transferId must be a UUID',
      '$.payload.transferId',
    );
  }

  const transferVersionRaw = payload.transferVersion;
  if (typeof transferVersionRaw !== 'string' || !TRANSFER_VERSION_PATTERN.test(transferVersionRaw)) {
    return failure(
      'INVALID_TRANSFER_VERSION',
      'payload.transferVersion must be a positive decimal BIGINT string',
      '$.payload.transferVersion',
    );
  }
  if (exceedsInt64(transferVersionRaw)) {
    return failure(
      'INVALID_TRANSFER_VERSION',
      `payload.transferVersion exceeds BIGINT upper bound ${TRANSFER_VERSION_MAX_DECIMAL}`,
      '$.payload.transferVersion',
    );
  }

  const dispatch = payload.dispatch;
  if (!isPlainObject(dispatch) || Object.keys(dispatch).length === 0) {
    return failure('INVALID_DISPATCH', 'payload.dispatch must be a non-empty object', '$.payload.dispatch');
  }

  const evidenceRaw = payload.recipientRequirementEvidenceRevisionId;
  if (typeof evidenceRaw !== 'string' || !UUID_PATTERN.test(evidenceRaw)) {
    return failure(
      'INVALID_EVIDENCE_REVISION',
      'payload.recipientRequirementEvidenceRevisionId must be a UUID',
      '$.payload.recipientRequirementEvidenceRevisionId',
    );
  }

  const command: CommandRequest = {
    wireVersion: WIRE_VERSION,
    commandCode: COMMAND_CODE,
    header,
    payload: {
      expected,
      transferId: transferIdRaw.toLowerCase(),
      transferVersion: transferVersionRaw,
      dispatch,
      recipientRequirementEvidenceRevisionId: evidenceRaw.toLowerCase(),
    },
  };

  return { ok: true, command };
}

/* -------------------------------------------------------------- service */

function buildResponse(
  command: CommandRequest,
  digest: string,
  committedAt: string,
): CommandResponse {
  const { dispatch, transferId, transferVersion } = command.payload;

  const moldId = pickUuid(dispatch.moldId) ?? derivedUuid(digest, 'mold');
  const subjectId = pickUuid(dispatch.subjectId) ?? derivedUuid(digest, 'subject');

  const controlSource: JsonObject = isPlainObject(dispatch.control) ? dispatch.control : {};
  const positionSource: JsonObject = isPlainObject(controlSource.position)
    ? controlSource.position
    : {};
  const state: CustodyPositionState =
    positionSource.state === 'return_in_transit' ? 'return_in_transit' : 'outbound_in_transit';

  const transferSource: JsonObject = isPlainObject(dispatch.transfer) ? dispatch.transfer : {};

  const result: CommandResult = {
    moldId,
    subjectId,
    control: {
      ...controlSource,
      position: { ...positionSource, state, moldId, subjectId },
    },
    transfer: {
      ...transferSource,
      transferId,
      transferVersion,
      transferState: 'dispatched',
      dispatchCommittedAt: committedAt,
    },
    eventId: derivedUuid(digest, 'event'),
    eventKind: 'custody_dispatched',
    financialEffect: false,
    technicalEligibilityEffect: 'unchanged',
  };

  return {
    wireVersion: WIRE_VERSION,
    commandCode: COMMAND_CODE,
    receiptId: derivedUuid(digest, 'receipt'),
    commandRevisionId: derivedUuid(digest, 'command-revision'),
    requestDigest: digest,
    committedAt,
    result,
  };
}

/* -------------------------------------------------------------- handler */

export function createDispatchCustodyTransferHandler(
  deps: HandlerDeps = {},
): (input: unknown) => HandlerResult {
  const store = deps.store ?? createInMemoryCustodyTransferStore();
  const clock = deps.clock ?? ((): Date => new Date());

  return (input: unknown): HandlerResult => {
    const validation = validateCommand(input);
    if (!validation.ok) {
      return { ok: false, error: validation.error };
    }

    const command = validation.command;
    const digest = computeRequestDigest(command);

    // 幂等重放：同一请求摘要直接复用已提交回执
    const replay = store.findByDigest(digest);
    if (replay !== undefined) {
      return { ok: true, response: replay.response, replayed: true };
    }

    // 幂等冲突：同一转运版本已用不同入参提交过
    const conflict = store.findByTransfer(
      command.payload.transferId,
      command.payload.transferVersion,
    );
    if (conflict !== undefined) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          status: 409,
          message: `transfer ${command.payload.transferId}@${command.payload.transferVersion} was already committed with a different request digest`,
          details: {
            path: '$.payload.transferVersion',
            committedDigest: conflict.requestDigest,
            incomingDigest: digest,
            receiptId: conflict.receiptId,
          },
        },
      };
    }

    const committedAt = formatCommittedAt(clock());
    const response = buildResponse(command, digest, committedAt);

    store.save({
      receiptId: response.receiptId,
      commandRevisionId: response.commandRevisionId,
      requestDigest: response.requestDigest,
      transferId: command.payload.transferId,
      transferVersion: command.payload.transferVersion,
      committedAt,
      response,
    });

    return { ok: true, response, replayed: false };
  };
}

const defaultHandler = createDispatchCustodyTransferHandler();

export function handleDispatchCustodyTransfer(input: unknown): HandlerResult {
  return defaultHandler(input);
}

export default createDispatchCustodyTransferHandler;
