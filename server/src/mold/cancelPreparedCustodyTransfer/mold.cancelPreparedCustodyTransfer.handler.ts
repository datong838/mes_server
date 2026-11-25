/**
 * mold.cancelPreparedCustodyTransfer
 *
 * 取消一条「已预备(prepared)」状态的模具保管权转移指令。
 *
 * 分层（单文件内聚）：
 *   - handler：入参校验（wireVersion / commandCode / header / payload，additionalProperties=false）
 *   - service：业务编排（版本乐观锁、状态机、证据修订校验、幂等回执）
 *   - repo   ：数据访问（CustodyTransfer / EvidenceRevision / Receipt），内存实现 + 事务快照
 *
 * 冻结契约：cloud/contracts/schemas/mold.cancelPreparedCustodyTransfer.{request,response}.schema.json
 *   wireVersion = u22-mold-custody.design.1
 *   commandCode = mold.cancelPreparedCustodyTransfer
 *   result.eventId = null, eventKind = null, financialEffect = false,
 *   technicalEligibilityEffect = unchanged, transfer.transferState = cancelled
 */

import { createHash, randomUUID } from 'node:crypto';

/* ------------------------------------------------------------------ *
 * 1. 冻结契约常量
 * ------------------------------------------------------------------ */

export const WIRE_VERSION = 'u22-mold-custody.design.1' as const;
export const COMMAND_CODE = 'mold.cancelPreparedCustodyTransfer' as const;

/** BIGINT 上限：9223372036854775807 */
export const MAX_TRANSFER_VERSION = 9223372036854775807n;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSFER_VERSION_PATTERN = /^[1-9][0-9]*$/;
const ISO_MILLIS_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{3})Z$/;

const TOP_LEVEL_KEYS = ['wireVersion', 'commandCode', 'header', 'payload'] as const;
const PAYLOAD_KEYS = [
  'expected',
  'transferId',
  'transferVersion',
  'noDispatchOrUnknownEffectEvidenceRevisionId',
  'cancellationEvidenceRevisionId',
] as const;

/* ------------------------------------------------------------------ *
 * 2. 错误码
 * ------------------------------------------------------------------ */

export type MoldCommandErrorCode =
  | 'INVALID_ENVELOPE'
  | 'INVALID_HEADER'
  | 'INVALID_PAYLOAD'
  | 'INVALID_UUID'
  | 'INVALID_TRANSFER_VERSION'
  | 'TRANSFER_NOT_FOUND'
  | 'TRANSFER_VERSION_CONFLICT'
  | 'TRANSFER_STATE_NOT_CANCELLABLE'
  | 'EVIDENCE_NOT_FOUND'
  | 'EVIDENCE_KIND_MISMATCH'
  | 'EVIDENCE_TRANSFER_MISMATCH'
  | 'EVIDENCE_NOT_REGISTERED'
  | 'INTERNAL_ERROR';

const HTTP_STATUS: Readonly<Record<MoldCommandErrorCode, number>> = {
  INVALID_ENVELOPE: 400,
  INVALID_HEADER: 400,
  INVALID_PAYLOAD: 400,
  INVALID_UUID: 400,
  INVALID_TRANSFER_VERSION: 400,
  TRANSFER_NOT_FOUND: 404,
  TRANSFER_VERSION_CONFLICT: 409,
  TRANSFER_STATE_NOT_CANCELLABLE: 409,
  EVIDENCE_NOT_FOUND: 404,
  EVIDENCE_KIND_MISMATCH: 409,
  EVIDENCE_TRANSFER_MISMATCH: 409,
  EVIDENCE_NOT_REGISTERED: 409,
  INTERNAL_ERROR: 500,
};

export interface MoldCommandError {
  readonly code: MoldCommandErrorCode;
  readonly httpStatus: number;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

function makeError(
  code: MoldCommandErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): MoldCommandError {
  const base: MoldCommandError = { code, httpStatus: HTTP_STATUS[code], message };
  return details === undefined ? base : { code, httpStatus: HTTP_STATUS[code], message, details };
}

/* ------------------------------------------------------------------ *
 * 3. 契约类型
 * ------------------------------------------------------------------ */

export interface CancelPreparedCustodyTransferPayload {
  readonly expected: Readonly<Record<string, unknown>>;
  readonly transferId: string;
  readonly transferVersion: string;
  readonly noDispatchOrUnknownEffectEvidenceRevisionId: string;
  readonly cancellationEvidenceRevisionId: string;
}

export interface CancelPreparedCustodyTransferRequest {
  readonly wireVersion: typeof WIRE_VERSION;
  readonly commandCode: typeof COMMAND_CODE;
  readonly header: Readonly<Record<string, unknown>>;
  readonly payload: CancelPreparedCustodyTransferPayload;
}

export interface CustodyControlSnapshot {
  readonly controlVersion: string;
  readonly state: 'locked' | 'free';
  readonly lockOwnerId: string | null;
}

export interface CancelledCustodyTransferSnapshot {
  readonly transferId: string;
  readonly transferVersion: string;
  readonly transferState: 'cancelled';
}

export interface CancelPreparedCustodyTransferResult {
  readonly moldId: string;
  readonly subjectId: string;
  readonly control: CustodyControlSnapshot;
  readonly transfer: CancelledCustodyTransferSnapshot;
  readonly eventId: null;
  readonly eventKind: null;
  readonly financialEffect: false;
  readonly technicalEligibilityEffect: 'unchanged';
}

export interface CancelPreparedCustodyTransferResponse {
  readonly wireVersion: typeof WIRE_VERSION;
  readonly commandCode: typeof COMMAND_CODE;
  readonly receiptId: string;
  readonly commandRevisionId: string;
  readonly requestDigest: string;
  readonly committedAt: string;
  readonly result: CancelPreparedCustodyTransferResult;
}

export type CommandOutcome =
  | { readonly ok: true; readonly response: CancelPreparedCustodyTransferResponse }
  | { readonly ok: false; readonly error: MoldCommandError };

function fail(
  code: MoldCommandErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): CommandOutcome {
  return { ok: false, error: makeError(code, message, details) };
}

/* ------------------------------------------------------------------ *
 * 4. 工具函数
 * ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findUnknownKeys(value: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key));
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
  return `{${entries.join(',')}}`;
}

/** 稳定的 sha256 请求指纹（键序无关）。 */
export function computeRequestDigest(request: CancelPreparedCustodyTransferRequest): string {
  return createHash('sha256').update(canonicalize(request), 'utf8').digest('hex');
}

/** 契约要求微秒精度：yyyy-MM-ddTHH:mm:ss.ffffffZ */
function formatCommittedAt(date: Date): string {
  const iso = date.toISOString();
  const matched = ISO_MILLIS_PATTERN.exec(iso);
  if (matched === null) {
    throw new Error(`unexpected ISO timestamp: ${iso}`);
  }
  return `${matched[1]}.${matched[2]}000Z`;
}

/* ------------------------------------------------------------------ *
 * 5. 数据访问层（repo）
 * ------------------------------------------------------------------ */

export type CustodyTransferState = 'prepared' | 'dispatched' | 'received' | 'cancelled';

export type EvidenceKind = 'no_dispatch_or_unknown_effect' | 'cancellation';

export interface CustodyTransferRecord {
  readonly transferId: string;
  readonly moldId: string;
  readonly subjectId: string;
  readonly transferVersion: string;
  readonly transferState: CustodyTransferState;
  readonly control: CustodyControlSnapshot;
  readonly evidenceRevisionIds: readonly string[];
  readonly cancelledAt?: string;
  readonly cancellationReceiptId?: string;
}

export interface EvidenceRevisionRecord {
  readonly revisionId: string;
  readonly transferId: string;
  readonly kind: EvidenceKind;
  readonly recordedAt: string;
}

export interface StoredReceipt {
  readonly requestDigest: string;
  readonly requestId: string | null;
  readonly response: CancelPreparedCustodyTransferResponse;
  readonly transferVersionAfter: string;
}

export interface MoldCustodyRepository {
  getTransfer(transferId: string): Promise<CustodyTransferRecord | undefined>;
  putTransfer(record: CustodyTransferRecord): Promise<void>;
  getEvidenceRevision(revisionId: string): Promise<EvidenceRevisionRecord | undefined>;
  getReceiptByDigest(requestDigest: string): Promise<StoredReceipt | undefined>;
  putReceipt(receipt: StoredReceipt): Promise<void>;
  runInTransaction<T>(work: () => Promise<T>): Promise<T>;
}

/** 内存实现；runInTransaction 通过快照实现失败回滚。 */
export class InMemoryMoldCustodyRepository implements MoldCustodyRepository {
  private readonly transfers = new Map<string, CustodyTransferRecord>();
  private readonly evidenceRevisions = new Map<string, EvidenceRevisionRecord>();
  private readonly receipts = new Map<string, StoredReceipt>();

  registerTransfer(record: CustodyTransferRecord): void {
    this.transfers.set(record.transferId, record);
  }

  registerEvidenceRevision(record: EvidenceRevisionRecord): void {
    this.evidenceRevisions.set(record.revisionId, record);
  }

  async getTransfer(transferId: string): Promise<CustodyTransferRecord | undefined> {
    return this.transfers.get(transferId);
  }

  async putTransfer(record: CustodyTransferRecord): Promise<void> {
    this.transfers.set(record.transferId, record);
  }

  async getEvidenceRevision(revisionId: string): Promise<EvidenceRevisionRecord | undefined> {
    return this.evidenceRevisions.get(revisionId);
  }

  async getReceiptByDigest(requestDigest: string): Promise<StoredReceipt | undefined> {
    return this.receipts.get(requestDigest);
  }

  async putReceipt(receipt: StoredReceipt): Promise<void> {
    this.receipts.set(receipt.requestDigest, receipt);
  }

  async runInTransaction<T>(work: () => Promise<T>): Promise<T> {
    const transfersSnapshot = new Map(this.transfers);
    const evidenceSnapshot = new Map(this.evidenceRevisions);
    const receiptsSnapshot = new Map(this.receipts);
    try {
      return await work();
    } catch (error) {
      InMemoryMoldCustodyRepository.restore(this.transfers, transfersSnapshot);
      InMemoryMoldCustodyRepository.restore(this.evidenceRevisions, evidenceSnapshot);
      InMemoryMoldCustodyRepository.restore(this.receipts, receiptsSnapshot);
      throw error;
    }
  }

  private static restore<K, V>(target: Map<K, V>, snapshot: Map<K, V>): void {
    target.clear();
    for (const [key, value] of snapshot) {
      target.set(key, value);
    }
  }
}

/* ------------------------------------------------------------------ *
 * 6. 业务层（service）
 * ------------------------------------------------------------------ */

export class CancelPreparedCustodyTransferService {
  constructor(
    private readonly repository: MoldCustodyRepository,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async execute(request: CancelPreparedCustodyTransferRequest): Promise<CommandOutcome> {
    const requestDigest = computeRequestDigest(request);

    // 幂等：同一 requestDigest 重复提交直接返回首次回执，不再改状态。
    const replayed = await this.repository.getReceiptByDigest(requestDigest);
    if (replayed !== undefined) {
      return { ok: true, response: replayed.response };
    }

    try {
      return await this.repository.runInTransaction(async () => {
        const payload = request.payload;
        const transfer = await this.repository.getTransfer(payload.transferId);
        if (transfer === undefined) {
          return fail('TRANSFER_NOT_FOUND', `custody transfer ${payload.transferId} not found`, {
            transferId: payload.transferId,
          });
        }
        if (transfer.transferVersion !== payload.transferVersion) {
          return fail(
            'TRANSFER_VERSION_CONFLICT',
            `custody transfer ${payload.transferId} version mismatch`,
            {
              transferId: payload.transferId,
              expectedVersion: payload.transferVersion,
              actualVersion: transfer.transferVersion,
            },
          );
        }
        if (transfer.transferState !== 'prepared') {
          return fail(
            'TRANSFER_STATE_NOT_CANCELLABLE',
            `custody transfer ${payload.transferId} is ${transfer.transferState}, only prepared can be cancelled`,
            { transferId: payload.transferId, transferState: transfer.transferState },
          );
        }

        const evidenceFailure = await this.verifyEvidence(transfer, payload);
        if (evidenceFailure !== undefined) {
          return evidenceFailure;
        }

        const committedAt = formatCommittedAt(this.clock());
        const receiptId = randomUUID();
        const commandRevisionId = randomUUID();
        const nextVersion = (BigInt(transfer.transferVersion) + 1n).toString();

        const cancelledTransfer: CustodyTransferRecord = {
          ...transfer,
          transferVersion: nextVersion,
          transferState: 'cancelled',
          cancelledAt: committedAt,
          cancellationReceiptId: receiptId,
        };

        const response: CancelPreparedCustodyTransferResponse = {
          wireVersion: WIRE_VERSION,
          commandCode: COMMAND_CODE,
          receiptId,
          commandRevisionId,
          requestDigest,
          committedAt,
          result: {
            moldId: transfer.moldId,
            subjectId: transfer.subjectId,
            // 取消只改变 transfer 状态：不产生财务影响、不改变技术资格、控制面保持不变。
            control: {
              controlVersion: transfer.control.controlVersion,
              state: transfer.control.state,
              lockOwnerId: transfer.control.lockOwnerId,
            },
            transfer: {
              transferId: cancelledTransfer.transferId,
              transferVersion: cancelledTransfer.transferVersion,
              transferState: 'cancelled',
            },
            eventId: null,
            eventKind: null,
            financialEffect: false,
            technicalEligibilityEffect: 'unchanged',
          },
        };

        await this.repository.putTransfer(cancelledTransfer);
        await this.repository.putReceipt({
          requestDigest,
          requestId: typeof request.header['requestId'] === 'string' ? request.header['requestId'] : null,
          response,
          transferVersionAfter: nextVersion,
        });

        return { ok: true, response };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fail('INTERNAL_ERROR', `failed to cancel custody transfer: ${message}`);
    }
  }

  /** 校验两份证据修订：存在、归属本 transfer、类型正确、且已登记在该 transfer 上。 */
  private async verifyEvidence(
    transfer: CustodyTransferRecord,
    payload: CancelPreparedCustodyTransferPayload,
  ): Promise<CommandOutcome | undefined> {
    const checks: ReadonlyArray<{
      readonly field: string;
      readonly revisionId: string;
      readonly expectedKind: EvidenceKind;
    }> = [
      {
        field: 'noDispatchOrUnknownEffectEvidenceRevisionId',
        revisionId: payload.noDispatchOrUnknownEffectEvidenceRevisionId,
        expectedKind: 'no_dispatch_or_unknown_effect',
      },
      {
        field: 'cancellationEvidenceRevisionId',
        revisionId: payload.cancellationEvidenceRevisionId,
        expectedKind: 'cancellation',
      },
    ];

    for (const check of checks) {
      const revision = await this.repository.getEvidenceRevision(check.revisionId);
      if (revision === undefined) {
        return fail('EVIDENCE_NOT_FOUND', `evidence revision ${check.revisionId} not found`, {
          field: check.field,
          revisionId: check.revisionId,
        });
      }
      if (revision.transferId !== transfer.transferId) {
        return fail(
          'EVIDENCE_TRANSFER_MISMATCH',
          `evidence revision ${check.revisionId} belongs to another transfer`,
          {
            field: check.field,
            revisionId: check.revisionId,
            expectedTransferId: transfer.transferId,
            actualTransferId: revision.transferId,
          },
        );
      }
      if (revision.kind !== check.expectedKind) {
        return fail(
          'EVIDENCE_KIND_MISMATCH',
          `evidence revision ${check.revisionId} kind mismatch`,
          {
            field: check.field,
            revisionId: check.revisionId,
            expectedKind: check.expectedKind,
            actualKind: revision.kind,
          },
        );
      }
      if (!transfer.evidenceRevisionIds.includes(check.revisionId)) {
        return fail(
          'EVIDENCE_NOT_REGISTERED',
          `evidence revision ${check.revisionId} is not registered on transfer ${transfer.transferId}`,
          { field: check.field, revisionId: check.revisionId },
        );
      }
    }

    return undefined;
  }
}

/* ------------------------------------------------------------------ *
 * 7. 入参校验 + handler 编排
 * ------------------------------------------------------------------ */

type ValidationResult =
  | { readonly ok: true; readonly request: CancelPreparedCustodyTransferRequest }
  | { readonly ok: false; readonly error: MoldCommandError };

function invalid(
  code: MoldCommandErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): ValidationResult {
  return { ok: false, error: makeError(code, message, details) };
}

function readUuidField(
  payload: Record<string, unknown>,
  field: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: MoldCommandError } {
  const raw = payload[field];
  if (typeof raw !== 'string') {
    return {
      ok: false,
      error: makeError('INVALID_PAYLOAD', `payload.${field} must be a string`, { field }),
    };
  }
  if (!UUID_PATTERN.test(raw)) {
    return {
      ok: false,
      error: makeError('INVALID_UUID', `payload.${field} must be a lowercase uuid`, { field, value: raw }),
    };
  }
  return { ok: true, value: raw };
}

export function validateCancelPreparedCustodyTransferRequest(raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) {
    return invalid('INVALID_ENVELOPE', 'request body must be a JSON object');
  }

  const unknownTop = findUnknownKeys(raw, TOP_LEVEL_KEYS);
  if (unknownTop.length > 0) {
    return invalid('INVALID_ENVELOPE', `unexpected top-level field(s): ${unknownTop.join(', ')}`, {
      fields: unknownTop,
    });
  }

  if (raw['wireVersion'] !== WIRE_VERSION) {
    return invalid('INVALID_ENVELOPE', `wireVersion must be "${WIRE_VERSION}"`, { field: 'wireVersion' });
  }
  if (raw['commandCode'] !== COMMAND_CODE) {
    return invalid('INVALID_ENVELOPE', `commandCode must be "${COMMAND_CODE}"`, { field: 'commandCode' });
  }

  const header = raw['header'];
  if (!isPlainObject(header)) {
    return invalid('INVALID_HEADER', 'header must be an object', { field: 'header' });
  }
  if (header['requestId'] !== undefined && typeof header['requestId'] !== 'string') {
    return invalid('INVALID_HEADER', 'header.requestId must be a string when present', {
      field: 'header.requestId',
    });
  }

  const payload = raw['payload'];
  if (!isPlainObject(payload)) {
    return invalid('INVALID_PAYLOAD', 'payload must be an object', { field: 'payload' });
  }
  const unknownPayload = findUnknownKeys(payload, PAYLOAD_KEYS);
  if (unknownPayload.length > 0) {
    return invalid('INVALID_PAYLOAD', `unexpected payload field(s): ${unknownPayload.join(', ')}`, {
      fields: unknownPayload,
    });
  }

  const expected = payload['expected'];
  if (!isPlainObject(expected)) {
    return invalid('INVALID_PAYLOAD', 'payload.expected must be an object', { field: 'expected' });
  }

  const transferId = readUuidField(payload, 'transferId');
  if (!transferId.ok) {
    return { ok: false, error: transferId.error };
  }

  const rawVersion = payload['transferVersion'];
  if (typeof rawVersion !== 'string') {
    return invalid('INVALID_PAYLOAD', 'payload.transferVersion must be a decimal string', {
      field: 'transferVersion',
    });
  }
  if (!TRANSFER_VERSION_PATTERN.test(rawVersion)) {
    return invalid('INVALID_TRANSFER_VERSION', 'payload.transferVersion must match ^[1-9][0-9]*$', {
      field: 'transferVersion',
      value: rawVersion,
    });
  }
  if (BigInt(rawVersion) > MAX_TRANSFER_VERSION) {
    return invalid('INVALID_TRANSFER_VERSION', 'payload.transferVersion exceeds BIGINT range', {
      field: 'transferVersion',
      value: rawVersion,
    });
  }

  const noDispatchEvidence = readUuidField(payload, 'noDispatchOrUnknownEffectEvidenceRevisionId');
  if (!noDispatchEvidence.ok) {
    return { ok: false, error: noDispatchEvidence.error };
  }

  const cancellationEvidence = readUuidField(payload, 'cancellationEvidenceRevisionId');
  if (!cancellationEvidence.ok) {
    return { ok: false, error: cancellationEvidence.error };
  }

  return {
    ok: true,
    request: {
      wireVersion: WIRE_VERSION,
      commandCode: COMMAND_CODE,
      header,
      payload: {
        expected,
        transferId: transferId.value,
        transferVersion: rawVersion,
        noDispatchOrUnknownEffectEvidenceRevisionId: noDispatchEvidence.value,
        cancellationEvidenceRevisionId: cancellationEvidence.value,
      },
    },
  };
}

export interface MoldCancelPreparedCustodyTransferHandlerOptions {
  readonly repository?: MoldCustodyRepository;
  readonly clock?: () => Date;
}

export class MoldCancelPreparedCustodyTransferHandler {
  private readonly service: CancelPreparedCustodyTransferService;

  constructor(options: MoldCancelPreparedCustodyTransferHandlerOptions = {}) {
    const repository = options.repository ?? new InMemoryMoldCustodyRepository();
    const clock = options.clock ?? ((): Date => new Date());
    this.service = new CancelPreparedCustodyTransferService(repository, clock);
  }

  async handle(rawRequest: unknown): Promise<CommandOutcome> {
    const validation = validateCancelPreparedCustodyTransferRequest(rawRequest);
    if (!validation.ok) {
      return { ok: false, error: validation.error };
    }
    try {
      return await this.service.execute(validation.request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fail('INTERNAL_ERROR', `unhandled handler failure: ${message}`);
    }
  }
}

let sharedHandler: MoldCancelPreparedCustodyTransferHandler | null = null;

/** 进程级默认 handler（共享同一内存 repo，保证跨调用幂等）。 */
export function moldCancelPreparedCustodyTransferHandler(rawRequest: unknown): Promise<CommandOutcome> {
  if (sharedHandler === null) {
    sharedHandler = new MoldCancelPreparedCustodyTransferHandler();
  }
  return sharedHandler.handle(rawRequest);
}

export function resetDefaultMoldCancelPreparedCustodyTransferHandler(): void {
  sharedHandler = null;
}
