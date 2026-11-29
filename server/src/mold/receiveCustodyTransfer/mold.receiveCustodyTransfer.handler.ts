/**
 * mold.receiveCustodyTransfer — 模具保管权接收（custody received）。
 *
 * 冻结契约（只读）：
 *   cloud/contracts/schemas/mold.receiveCustodyTransfer.request.schema.json
 *   cloud/contracts/schemas/mold.receiveCustodyTransfer.response.schema.json
 *
 * 分层（允许同文件，但职责必须清晰）：
 *   - handler : 入参校验 validateRequest() + 编排 handleReceiveCustodyTransfer() + 错误码
 *   - service : 幂等重放、幂等键复用、乐观锁(transferVersion)、状态机规则
 *   - repo    : MoldCustodyRepo（内存实现，按 requestDigest 与 transferId:transferVersion 去重）
 */

import { createHash, randomUUID } from 'node:crypto';

export const WIRE_VERSION = 'u22-mold-custody.design.1' as const;
export const COMMAND_CODE = 'mold.receiveCustodyTransfer' as const;
/** BIGINT 锁内核上界（<= 9223372036854775807）。 */
export const MAX_BIGINT = 9223372036854775807n;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BIGINT_DEC_RE = /^[1-9][0-9]*$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const COMMITTED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export type PositionState = 'at_internal' | 'at_external';
export type PhysicalConditionCode = 'intact' | 'damaged';
export type TransferState = 'dispatched' | 'in_transit' | 'received';

/* ------------------------------------------------------------------ *
 * 契约类型
 * ------------------------------------------------------------------ */

export interface RequestHeader {
  requestId: string;
  actorId?: string;
  sentAt?: string;
  [key: string]: unknown;
}

export interface ExpectedState {
  transferVersion?: string;
  controlVersion?: string;
  [key: string]: unknown;
}

export interface ConfirmedPosition {
  state: PositionState;
  locationId?: string;
  confirmedAt?: string;
  [key: string]: unknown;
}

export interface PhysicalCondition {
  condition: PhysicalConditionCode;
  note?: string | null;
  [key: string]: unknown;
}

export interface ReceiveCustodyTransferPayload {
  expected: ExpectedState;
  transferId: string;
  transferVersion: string;
  originalDispatchEventId: string;
  receivedPosition: ConfirmedPosition;
  receive: PhysicalCondition;
  independentConfirmationRevisionId: string;
  responsibilityExceptionRevisionId: string | null;
}

export interface ReceiveCustodyTransferRequest {
  wireVersion: typeof WIRE_VERSION;
  commandCode: typeof COMMAND_CODE;
  header: RequestHeader;
  payload: ReceiveCustodyTransferPayload;
}

export interface ControlView {
  controlId: string;
  controlVersion: string;
  position: { state: PositionState; locationId?: string };
  [key: string]: unknown;
}

export interface TransferView {
  transferId: string;
  transferVersion: string;
  transferState: 'received';
  [key: string]: unknown;
}

export interface ReceiptResult {
  moldId: string;
  subjectId: string;
  control: ControlView;
  transfer: TransferView;
  eventId: string;
  eventKind: 'custody_received';
  financialEffect: false;
  technicalEligibilityEffect: 'unchanged';
}

export interface ReceiveCustodyTransferResponse {
  wireVersion: typeof WIRE_VERSION;
  commandCode: typeof COMMAND_CODE;
  receiptId: string;
  commandRevisionId: string;
  requestDigest: string;
  committedAt: string;
  result: ReceiptResult;
}

/* ------------------------------------------------------------------ *
 * 错误码与返回信封
 * ------------------------------------------------------------------ */

export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'TRANSFER_NOT_FOUND'
  | 'TRANSFER_VERSION_CONFLICT'
  | 'EXPECTED_STATE_MISMATCH'
  | 'TRANSFER_STATE_CONFLICT'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'INTERNAL_ERROR';

export interface CommandError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface HandlerSuccess {
  ok: true;
  status: 200;
  body: ReceiveCustodyTransferResponse;
  replay: boolean;
}

export interface HandlerFailure {
  ok: false;
  status: 400 | 404 | 409 | 500;
  error: CommandError;
}

export type HandlerResult = HandlerSuccess | HandlerFailure;

/* ------------------------------------------------------------------ *
 * 通用工具
 * ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface Issue {
  path: string;
  message: string;
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortValue(value[key]);
    return out;
  }
  return value;
}

/** 规范化 JSON（键排序）后再做 sha256，保证同一语义请求得到同一 digest。 */
export function computeRequestDigest(request: unknown): string {
  return createHash('sha256').update(JSON.stringify(sortValue(request)), 'utf8').digest('hex');
}

/** committedAt 必须是 6 位微秒的 UTC 时间戳。 */
export function formatCommittedAt(date: Date): string {
  const iso = date.toISOString();
  const withMicros = `${iso.slice(0, -1)}000Z`;
  if (!COMMITTED_AT_RE.test(withMicros)) {
    throw new Error(`invalid committedAt: ${withMicros}`);
  }
  return withMicros;
}

/* ------------------------------------------------------------------ *
 * 字段级校验
 * ------------------------------------------------------------------ */

function validateUuid(value: unknown, path: string, issues: Issue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (!UUID_RE.test(value)) {
    issues.push({ path, message: 'must be an RFC 4122 UUID' });
    return undefined;
  }
  return value;
}

function validateNullableUuid(value: unknown, path: string, issues: Issue[]): string | null | undefined {
  if (value === null) return null;
  return validateUuid(value, path, issues);
}

function validateBigintString(value: unknown, path: string, issues: Issue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a decimal BIGINT string' });
    return undefined;
  }
  if (!BIGINT_DEC_RE.test(value)) {
    issues.push({ path, message: 'must match ^[1-9][0-9]*$ (positive, no leading zeros)' });
    return undefined;
  }
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    issues.push({ path, message: 'must be a parsable BIGINT decimal string' });
    return undefined;
  }
  if (parsed > MAX_BIGINT) {
    issues.push({ path, message: `must be <= ${MAX_BIGINT.toString(10)}` });
    return undefined;
  }
  return value;
}

function validateHeader(raw: unknown, issues: Issue[]): RequestHeader | undefined {
  const path = '$.header';
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  const local: Issue[] = [];
  const requestId = validateUuid(raw['requestId'], `${path}.requestId`, local);
  let actorId: string | undefined;
  if (raw['actorId'] !== undefined) {
    actorId = validateUuid(raw['actorId'], `${path}.actorId`, local);
  }
  let sentAt: string | undefined;
  if (raw['sentAt'] !== undefined) {
    if (typeof raw['sentAt'] !== 'string') {
      local.push({ path: `${path}.sentAt`, message: 'must be an ISO-8601 timestamp string' });
    } else {
      sentAt = raw['sentAt'];
    }
  }
  issues.push(...local);
  if (requestId === undefined || local.length > 0) return undefined;
  const header: RequestHeader = { ...raw, requestId };
  if (actorId !== undefined) header.actorId = actorId;
  if (sentAt !== undefined) header.sentAt = sentAt;
  return header;
}

function validateExpected(raw: unknown, path: string, issues: Issue[]): ExpectedState | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  const local: Issue[] = [];
  const out: ExpectedState = {};
  for (const key of Object.keys(raw)) {
    if (key === 'transferVersion' || key === 'controlVersion') {
      const parsed = validateBigintString(raw[key], `${path}.${key}`, local);
      if (parsed !== undefined) out[key] = parsed;
    } else {
      out[key] = raw[key];
    }
  }
  issues.push(...local);
  return local.length > 0 ? undefined : out;
}

function validatePosition(raw: unknown, path: string, issues: Issue[]): ConfirmedPosition | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  const local: Issue[] = [];
  const state = raw['state'];
  if (state !== 'at_internal' && state !== 'at_external') {
    local.push({ path: `${path}.state`, message: 'must be one of "at_internal" | "at_external"' });
  }
  let locationId: string | undefined;
  if (raw['locationId'] !== undefined) {
    locationId = validateUuid(raw['locationId'], `${path}.locationId`, local);
  }
  let confirmedAt: string | undefined;
  if (raw['confirmedAt'] !== undefined) {
    if (typeof raw['confirmedAt'] !== 'string') {
      local.push({ path: `${path}.confirmedAt`, message: 'must be an ISO-8601 timestamp string' });
    } else {
      confirmedAt = raw['confirmedAt'];
    }
  }
  issues.push(...local);
  if (local.length > 0) return undefined;
  const out: ConfirmedPosition = { state: state as PositionState };
  if (locationId !== undefined) out.locationId = locationId;
  if (confirmedAt !== undefined) out.confirmedAt = confirmedAt;
  return out;
}

function validatePhysical(raw: unknown, path: string, issues: Issue[]): PhysicalCondition | undefined {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  const local: Issue[] = [];
  const condition = raw['condition'];
  if (condition !== 'intact' && condition !== 'damaged') {
    local.push({ path: `${path}.condition`, message: 'must be one of "intact" | "damaged"' });
  }
  let note: string | null | undefined;
  if (raw['note'] !== undefined) {
    if (raw['note'] === null) note = null;
    else if (typeof raw['note'] === 'string') note = raw['note'];
    else local.push({ path: `${path}.note`, message: 'must be a string or null' });
  }
  issues.push(...local);
  if (local.length > 0) return undefined;
  const out: PhysicalCondition = { condition: condition as PhysicalConditionCode };
  if (note !== undefined) out.note = note;
  return out;
}

const PAYLOAD_KEYS = [
  'expected',
  'transferId',
  'transferVersion',
  'originalDispatchEventId',
  'receivedPosition',
  'receive',
  'independentConfirmationRevisionId',
  'responsibilityExceptionRevisionId',
] as const;

function validatePayload(raw: unknown, issues: Issue[]): ReceiveCustodyTransferPayload | undefined {
  const path = '$.payload';
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  const local: Issue[] = [];

  for (const key of PAYLOAD_KEYS) {
    if (!(key in raw)) local.push({ path: `${path}.${key}`, message: 'is required' });
  }
  for (const key of Object.keys(raw)) {
    if (!(PAYLOAD_KEYS as readonly string[]).includes(key)) {
      local.push({ path: `${path}.${key}`, message: 'additional property is not allowed' });
    }
  }

  const expected = validateExpected(raw['expected'], `${path}.expected`, local);
  const transferId = validateUuid(raw['transferId'], `${path}.transferId`, local);
  const transferVersion = validateBigintString(raw['transferVersion'], `${path}.transferVersion`, local);
  const originalDispatchEventId = validateUuid(
    raw['originalDispatchEventId'],
    `${path}.originalDispatchEventId`,
    local,
  );
  const receivedPosition = validatePosition(raw['receivedPosition'], `${path}.receivedPosition`, local);
  const receive = validatePhysical(raw['receive'], `${path}.receive`, local);
  const independentConfirmationRevisionId = validateUuid(
    raw['independentConfirmationRevisionId'],
    `${path}.independentConfirmationRevisionId`,
    local,
  );
  const responsibilityExceptionRevisionId = validateNullableUuid(
    raw['responsibilityExceptionRevisionId'],
    `${path}.responsibilityExceptionRevisionId`,
    local,
  );

  issues.push(...local);

  if (
    expected === undefined ||
    transferId === undefined ||
    transferVersion === undefined ||
    originalDispatchEventId === undefined ||
    receivedPosition === undefined ||
    receive === undefined ||
    independentConfirmationRevisionId === undefined ||
    responsibilityExceptionRevisionId === undefined
  ) {
    return undefined;
  }

  return {
    expected,
    transferId,
    transferVersion,
    originalDispatchEventId,
    receivedPosition,
    receive,
    independentConfirmationRevisionId,
    responsibilityExceptionRevisionId,
  };
}

const TOP_LEVEL_KEYS = ['wireVersion', 'commandCode', 'header', 'payload'] as const;

export type ValidationResult =
  | { ok: true; value: ReceiveCustodyTransferRequest }
  | { ok: false; issues: Issue[] };

/** 入参校验：严格贴合 request.schema.json（required / const / additionalProperties:false）。 */
export function validateRequest(raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'request body must be a JSON object' }] };
  }

  const issues: Issue[] = [];

  for (const key of Object.keys(raw)) {
    if (!(TOP_LEVEL_KEYS as readonly string[]).includes(key)) {
      issues.push({ path: `$.${key}`, message: 'additional property is not allowed' });
    }
  }
  if (raw['wireVersion'] !== WIRE_VERSION) {
    issues.push({ path: '$.wireVersion', message: `must equal "${WIRE_VERSION}"` });
  }
  if (raw['commandCode'] !== COMMAND_CODE) {
    issues.push({ path: '$.commandCode', message: `must equal "${COMMAND_CODE}"` });
  }

  const header = validateHeader(raw['header'], issues);
  const payload = validatePayload(raw['payload'], issues);

  if (header === undefined || payload === undefined || issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    value: { wireVersion: WIRE_VERSION, commandCode: COMMAND_CODE, header, payload },
  };
}

/* ------------------------------------------------------------------ *
 * repo 层（内存实现，可替换为真实持久化）
 * ------------------------------------------------------------------ */

export interface TransferRecord {
  transferId: string;
  transferVersion: string;
  transferState: TransferState;
  moldId: string;
  subjectId: string;
  controlId: string;
  controlVersion: string;
  positionState: PositionState;
  positionLocationId?: string;
  originalDispatchEventId?: string;
}

export interface CommitInput {
  record: TransferRecord;
  receipt: ReceiveCustodyTransferResponse;
  requestDigest: string;
  transferKey: string;
}

/**
 * 存储端口（M3 a-02，2026-11-29）。
 *
 * 原来是「具体类 + 同步方法」直接挂在 deps 上：没有接口可注入，PG 化得改 handler。
 * 抽成异步端口：生产注入通用 adapter，内存实现保留（行为不变，仍是单事务提交语义）。
 */
export interface MoldCustodyStore {
  getTransfer(transferId: string): Promise<TransferRecord | undefined>;
  findReceipt(requestDigest: string): Promise<ReceiveCustodyTransferResponse | undefined>;
  findDigestByTransferKey(transferKey: string): Promise<string | undefined>;
  /** 单事务提交：聚合版本推进 + receipt 落库 + 幂等键绑定（必须原子）。 */
  commit(input: CommitInput): Promise<void>;
}

export class MoldCustodyRepo implements MoldCustodyStore {
  private readonly transfers = new Map<string, TransferRecord>();
  private readonly receiptsByDigest = new Map<string, ReceiveCustodyTransferResponse>();
  private readonly digestByTransferKey = new Map<string, string>();

  constructor(seed: readonly TransferRecord[] = []) {
    for (const record of seed) this.transfers.set(record.transferId, { ...record });
  }

  async getTransfer(transferId: string): Promise<TransferRecord | undefined> {
    const record = this.transfers.get(transferId);
    return record === undefined ? undefined : { ...record };
  }

  async findReceipt(requestDigest: string): Promise<ReceiveCustodyTransferResponse | undefined> {
    return this.receiptsByDigest.get(requestDigest);
  }

  async findDigestByTransferKey(transferKey: string): Promise<string | undefined> {
    return this.digestByTransferKey.get(transferKey);
  }

  /** 单事务提交：聚合版本推进 + receipt 落库 + 幂等键绑定。 */
  async commit(input: CommitInput): Promise<void> {
    this.transfers.set(input.record.transferId, { ...input.record });
    this.receiptsByDigest.set(input.requestDigest, input.receipt);
    this.digestByTransferKey.set(input.transferKey, input.requestDigest);
  }
}

/* ------------------------------------------------------------------ *
 * handler 层（编排 + service 规则）
 * ------------------------------------------------------------------ */

export interface HandlerDeps {
  repo: MoldCustodyStore;
  now: () => Date;
  newId: () => string;
}

export function createDefaultDeps(seed: readonly TransferRecord[] = []): HandlerDeps {
  return {
    repo: new MoldCustodyRepo(seed),
    now: () => new Date(),
    newId: () => randomUUID(),
  };
}

function fail(status: HandlerFailure['status'], error: CommandError): HandlerFailure {
  return { ok: false, status, error };
}

export async function handleReceiveCustodyTransfer(
  raw: unknown,
  deps: HandlerDeps = createDefaultDeps(),
): Promise<HandlerResult> {
  // 1) handler: 入参校验
  const validation = validateRequest(raw);
  if (!validation.ok) {
    return fail(400, {
      code: 'VALIDATION_FAILED',
      message: 'request does not satisfy mold.receiveCustodyTransfer.request.schema.json',
      details: { issues: validation.issues },
    });
  }

  const request = validation.value;
  const payload = request.payload;
  const requestDigest = computeRequestDigest(request);
  if (!DIGEST_RE.test(requestDigest)) {
    return fail(500, { code: 'INTERNAL_ERROR', message: 'request digest computation produced an invalid value' });
  }

  // 2) service: 幂等重放（同 digest 直接返回首次 receipt）
  const existingReceipt = await deps.repo.findReceipt(requestDigest);
  if (existingReceipt !== undefined) {
    return { ok: true, status: 200, body: existingReceipt, replay: true };
  }

  // 3) service: 幂等键复用检测（同 transferId+transferVersion 但不同 digest）
  const transferKey = `${payload.transferId}:${payload.transferVersion}`;
  const boundDigest = await deps.repo.findDigestByTransferKey(transferKey);
  if (boundDigest !== undefined && boundDigest !== requestDigest) {
    return fail(409, {
      code: 'IDEMPOTENCY_KEY_REUSED',
      message: 'transferId/transferVersion was already committed with a different request digest',
      details: {
        transferId: payload.transferId,
        transferVersion: payload.transferVersion,
        boundDigest,
      },
    });
  }

  // 4) service: 聚合存在性
  const transfer = await deps.repo.getTransfer(payload.transferId);
  if (transfer === undefined) {
    return fail(404, {
      code: 'TRANSFER_NOT_FOUND',
      message: `custody transfer ${payload.transferId} not found`,
      details: { transferId: payload.transferId },
    });
  }

  // 5) service: 乐观锁（transferVersion 与存量聚合版本必须一致）
  if (transfer.transferVersion !== payload.transferVersion) {
    return fail(409, {
      code: 'TRANSFER_VERSION_CONFLICT',
      message: 'payload.transferVersion does not match the stored aggregate version',
      details: { expected: transfer.transferVersion, actual: payload.transferVersion, transferId: transfer.transferId },
    });
  }

  // 6) service: expected 前置条件
  if (payload.expected.transferVersion !== undefined && payload.expected.transferVersion !== transfer.transferVersion) {
    return fail(409, {
      code: 'EXPECTED_STATE_MISMATCH',
      message: 'expected.transferVersion does not match the current aggregate state',
      details: { field: 'transferVersion', expected: payload.expected.transferVersion, actual: transfer.transferVersion },
    });
  }
  if (payload.expected.controlVersion !== undefined && payload.expected.controlVersion !== transfer.controlVersion) {
    return fail(409, {
      code: 'EXPECTED_STATE_MISMATCH',
      message: 'expected.controlVersion does not match the current control state',
      details: { field: 'controlVersion', expected: payload.expected.controlVersion, actual: transfer.controlVersion },
    });
  }

  // 7) service: 状态机（已被其它命令接收则冲突）
  if (transfer.transferState === 'received') {
    return fail(409, {
      code: 'TRANSFER_STATE_CONFLICT',
      message: 'custody transfer has already been received by another command',
      details: { transferId: transfer.transferId, transferState: transfer.transferState },
    });
  }

  // 8) service: 生成 receipt
  let committedAt: string;
  try {
    committedAt = formatCommittedAt(deps.now());
  } catch {
    return fail(500, { code: 'INTERNAL_ERROR', message: 'failed to render committedAt timestamp' });
  }

  const receiptId = deps.newId();
  const commandRevisionId = deps.newId();
  const eventId = deps.newId();
  if (!UUID_RE.test(receiptId) || !UUID_RE.test(commandRevisionId) || !UUID_RE.test(eventId)) {
    return fail(500, { code: 'INTERNAL_ERROR', message: 'id generator produced a non-UUID value' });
  }

  const nextTransferVersion = (BigInt(transfer.transferVersion) + 1n).toString(10);
  const nextControlVersion = (BigInt(transfer.controlVersion) + 1n).toString(10);

  const position: { state: PositionState; locationId?: string } = { state: payload.receivedPosition.state };
  if (payload.receivedPosition.locationId !== undefined) {
    position.locationId = payload.receivedPosition.locationId;
  }

  const result: ReceiptResult = {
    moldId: transfer.moldId,
    subjectId: transfer.subjectId,
    control: {
      controlId: transfer.controlId,
      controlVersion: nextControlVersion,
      position,
    },
    transfer: {
      transferId: transfer.transferId,
      transferVersion: nextTransferVersion,
      transferState: 'received',
    },
    eventId,
    eventKind: 'custody_received',
    financialEffect: false,
    technicalEligibilityEffect: 'unchanged',
  };

  const body: ReceiveCustodyTransferResponse = {
    wireVersion: WIRE_VERSION,
    commandCode: COMMAND_CODE,
    receiptId,
    commandRevisionId,
    requestDigest,
    committedAt,
    result,
  };

  // 9) repo: 提交
  const updated: TransferRecord = {
    ...transfer,
    transferVersion: nextTransferVersion,
    transferState: 'received',
    controlVersion: nextControlVersion,
    positionState: payload.receivedPosition.state,
    originalDispatchEventId: payload.originalDispatchEventId,
  };
  if (payload.receivedPosition.locationId === undefined) {
    delete updated.positionLocationId;
  } else {
    updated.positionLocationId = payload.receivedPosition.locationId;
  }

  await deps.repo.commit({ record: updated, receipt: body, requestDigest, transferKey });

  return { ok: true, status: 200, body, replay: false };
}

export default handleReceiveCustodyTransfer;
