import { createHash, randomUUID } from 'node:crypto';

/**
 * mold.correctCustodyRecord
 *
 * 纠正一条错误的模具保管（custody）记录：
 *  - 输入为冻结契约 u22-mold-custody.design.1 的命令信封；
 *  - 输出为带幂等回执的 command receipt，并落地一条 custody_corrected 事件；
 *  - 资金影响恒为 false，技术可用性影响恒为 unchanged，transfer 恒为 null。
 */

export const WIRE_VERSION = 'u22-mold-custody.design.1' as const;
export const COMMAND_CODE = 'mold.correctCustodyRecord' as const;

/* -------------------------------------------------------------------------- */
/* 领域 / 契约类型                                                             */
/* -------------------------------------------------------------------------- */

export interface CustodyPosition {
  readonly siteId: string;
  readonly locationCode: string;
}

export type CustodyEventKind = 'custody_assigned' | 'custody_transferred' | 'custody_corrected';

export interface CustodyEventRecord {
  readonly eventId: string;
  readonly moldId: string;
  readonly subjectId: string;
  readonly kind: CustodyEventKind;
  readonly position: CustodyPosition;
  readonly revision: number;
  readonly recordedAt: string;
  readonly correctedFromEventId: string | null;
}

export type EvidenceStatus = 'complete' | 'incomplete';

export interface EvidenceRevisionRecord {
  readonly revisionId: string;
  readonly status: EvidenceStatus;
}

export interface CustodyControl {
  readonly custodyStatus: 'in_custody' | 'released';
  readonly custodianSubjectId: string;
  readonly position: CustodyPosition;
  readonly lastEventId: string;
  readonly revision: number;
}

export interface CorrectCustodyRecordResult {
  readonly moldId: string;
  readonly subjectId: string;
  readonly control: CustodyControl;
  readonly transfer: null;
  readonly eventId: string;
  readonly eventKind: 'custody_corrected';
  readonly financialEffect: false;
  readonly technicalEligibilityEffect: 'unchanged';
}

export interface CorrectCustodyRecordResponse {
  readonly wireVersion: typeof WIRE_VERSION;
  readonly commandCode: typeof COMMAND_CODE;
  readonly receiptId: string;
  readonly commandRevisionId: string;
  readonly requestDigest: string;
  readonly committedAt: string;
  readonly result: CorrectCustodyRecordResult;
}

export type MoldErrorCode =
  | 'INVALID_REQUEST'
  | 'UNSUPPORTED_WIRE_VERSION'
  | 'UNSUPPORTED_COMMAND_CODE'
  | 'ORIGINAL_EVENT_NOT_FOUND'
  | 'ORIGINAL_EVENT_NOT_CORRECTABLE'
  | 'EVIDENCE_NOT_FOUND'
  | 'EVIDENCE_INCOMPLETE'
  | 'ALREADY_CORRECTED'
  | 'STALE_EXPECTED_REVISION'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  readonly code: MoldErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult =
  | { readonly ok: true; readonly response: CorrectCustodyRecordResponse }
  | { readonly ok: false; readonly error: HandlerError };

export interface StoredReceipt {
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly response: CorrectCustodyRecordResponse;
}

/* -------------------------------------------------------------------------- */
/* Repo 层（数据访问，内存实现便于测试与本地运行）                              */
/* -------------------------------------------------------------------------- */

export interface MoldCustodyRepo {
  getEvent(eventId: string): Promise<CustodyEventRecord | undefined>;
  getEvidence(revisionId: string): Promise<EvidenceRevisionRecord | undefined>;
  findCorrectionForOriginalEvent(originalEventId: string): Promise<CustodyEventRecord | undefined>;
  currentStreamVersion(moldId: string): Promise<number>;
  appendEvent(event: CustodyEventRecord): Promise<void>;
  getReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined>;
  saveReceipt(receipt: StoredReceipt): Promise<void>;
}

export interface InMemoryMoldCustodyRepoSeed {
  readonly events?: readonly CustodyEventRecord[];
  readonly evidence?: readonly EvidenceRevisionRecord[];
}

export class InMemoryMoldCustodyRepo implements MoldCustodyRepo {
  private readonly events = new Map<string, CustodyEventRecord>();
  private readonly evidence = new Map<string, EvidenceRevisionRecord>();
  private readonly receipts = new Map<string, StoredReceipt>();

  constructor(seed: InMemoryMoldCustodyRepoSeed = {}) {
    for (const event of seed.events ?? []) {
      this.events.set(event.eventId, event);
    }
    for (const revision of seed.evidence ?? []) {
      this.evidence.set(revision.revisionId, revision);
    }
  }

  async getEvent(eventId: string): Promise<CustodyEventRecord | undefined> {
    return this.events.get(eventId);
  }

  async getEvidence(revisionId: string): Promise<EvidenceRevisionRecord | undefined> {
    return this.evidence.get(revisionId);
  }

  async findCorrectionForOriginalEvent(originalEventId: string): Promise<CustodyEventRecord | undefined> {
    for (const event of this.events.values()) {
      if (event.correctedFromEventId === originalEventId) {
        return event;
      }
    }
    return undefined;
  }

  async currentStreamVersion(moldId: string): Promise<number> {
    let version = 0;
    for (const event of this.events.values()) {
      if (event.moldId === moldId && event.revision > version) {
        version = event.revision;
      }
    }
    return version;
  }

  async appendEvent(event: CustodyEventRecord): Promise<void> {
    if (this.events.has(event.eventId)) {
      throw new Error(`duplicate custody event: ${event.eventId}`);
    }
    this.events.set(event.eventId, event);
  }

  async getReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
    return this.receipts.get(idempotencyKey);
  }

  async saveReceipt(receipt: StoredReceipt): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, receipt);
  }

  /** 测试 / 运维辅助：按写入顺序返回已落地事件。 */
  listEvents(): CustodyEventRecord[] {
    return [...this.events.values()];
  }
}

/* -------------------------------------------------------------------------- */
/* 通用工具                                                                    */
/* -------------------------------------------------------------------------- */

type JsonObject = Record<string, unknown>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMITTED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const REQUEST_KEYS: readonly string[] = ['wireVersion', 'commandCode', 'header', 'payload'];
const PAYLOAD_KEYS: readonly string[] = [
  'expected',
  'originalEventId',
  'correctedPosition',
  'originalErrorEvidenceRevisionId',
  'completeImpactEvidenceRevisionId',
  'correctionEvidenceRevisionId',
];
const EXPECTED_KEYS: readonly string[] = ['streamId', 'streamVersion'];
const POSITION_KEYS: readonly string[] = ['siteId', 'locationCode'];

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isUuidString(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function unknownKeys(source: JsonObject, allowed: readonly string[]): string[] {
  return Object.keys(source).filter((key) => !allowed.includes(key));
}

function fail(
  code: MoldErrorCode,
  message: string,
  details?: Record<string, unknown>,
): { ok: false; error: HandlerError } {
  const error: HandlerError = details === undefined ? { code, message } : { code, message, details };
  return { ok: false, error };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalize(value[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 契约要求 microsecond 精度（6 位小数）且以 Z 结尾。 */
function formatCommittedAt(date: Date): string {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const base = iso.slice(0, 19);
  const millis = iso.slice(20, 23);
  const formatted = `${base}.${millis}000Z`;
  if (!COMMITTED_AT_PATTERN.test(formatted)) {
    throw new Error(`cannot format committedAt: ${iso}`);
  }
  return formatted;
}

/* -------------------------------------------------------------------------- */
/* 入参校验（handler 层）                                                      */
/* -------------------------------------------------------------------------- */

interface ParsedHeader {
  readonly commandId: string;
  readonly idempotencyKey: string | null;
  readonly occurredAt: string | null;
}

interface ParsedExpected {
  readonly streamId: string;
  readonly streamVersion: number;
}

interface ParsedPayload {
  readonly expected: ParsedExpected;
  readonly originalEventId: string;
  readonly correctedPosition: CustodyPosition;
  readonly originalErrorEvidenceRevisionId: string;
  readonly completeImpactEvidenceRevisionId: string;
  readonly correctionEvidenceRevisionId: string;
}

interface ParsedRequest {
  readonly raw: JsonObject;
  readonly header: ParsedHeader;
  readonly payload: ParsedPayload;
}

function parseExpected(value: unknown): { ok: true; value: ParsedExpected } | { ok: false; error: HandlerError } {
  if (!isPlainObject(value)) {
    return fail('INVALID_REQUEST', 'payload.expected must be a JSON object');
  }
  const extra = unknownKeys(value, EXPECTED_KEYS);
  if (extra.length > 0) {
    return fail('INVALID_REQUEST', 'payload.expected contains unsupported properties', {
      unsupportedProperties: extra,
    });
  }
  const streamId = value['streamId'];
  if (!isUuidString(streamId)) {
    return fail('INVALID_REQUEST', 'payload.expected.streamId must be a uuid');
  }
  const streamVersion = value['streamVersion'];
  if (typeof streamVersion !== 'number' || !Number.isInteger(streamVersion) || streamVersion < 0) {
    return fail('INVALID_REQUEST', 'payload.expected.streamVersion must be a non-negative integer');
  }
  return { ok: true, value: { streamId, streamVersion } };
}

function parsePosition(
  value: unknown,
  path: string,
): { ok: true; value: CustodyPosition } | { ok: false; error: HandlerError } {
  if (!isPlainObject(value)) {
    return fail('INVALID_REQUEST', `${path} must be a JSON object`);
  }
  const extra = unknownKeys(value, POSITION_KEYS);
  if (extra.length > 0) {
    return fail('INVALID_REQUEST', `${path} contains unsupported properties`, {
      unsupportedProperties: extra,
    });
  }
  const siteId = value['siteId'];
  if (!isNonEmptyString(siteId)) {
    return fail('INVALID_REQUEST', `${path}.siteId must be a non-empty string`);
  }
  const locationCode = value['locationCode'];
  if (!isNonEmptyString(locationCode)) {
    return fail('INVALID_REQUEST', `${path}.locationCode must be a non-empty string`);
  }
  return { ok: true, value: { siteId, locationCode } };
}

function parseRequest(
  raw: unknown,
): { ok: true; value: ParsedRequest } | { ok: false; error: HandlerError } {
  if (!isPlainObject(raw)) {
    return fail('INVALID_REQUEST', 'request body must be a JSON object');
  }

  const extraRequestKeys = unknownKeys(raw, REQUEST_KEYS);
  if (extraRequestKeys.length > 0) {
    return fail('INVALID_REQUEST', 'request contains unsupported properties', {
      unsupportedProperties: extraRequestKeys,
    });
  }

  if (raw['wireVersion'] !== WIRE_VERSION) {
    return fail('UNSUPPORTED_WIRE_VERSION', `wireVersion must be "${WIRE_VERSION}"`, {
      received: raw['wireVersion'] ?? null,
    });
  }

  if (raw['commandCode'] !== COMMAND_CODE) {
    return fail('UNSUPPORTED_COMMAND_CODE', `commandCode must be "${COMMAND_CODE}"`, {
      received: raw['commandCode'] ?? null,
    });
  }

  const headerRaw = raw['header'];
  if (!isPlainObject(headerRaw)) {
    return fail('INVALID_REQUEST', 'header must be a JSON object');
  }

  const commandId = headerRaw['commandId'];
  if (!isUuidString(commandId)) {
    return fail('INVALID_REQUEST', 'header.commandId must be a uuid');
  }

  let idempotencyKey: string | null = null;
  const rawIdempotencyKey = headerRaw['idempotencyKey'];
  if (rawIdempotencyKey !== undefined) {
    if (!isNonEmptyString(rawIdempotencyKey) || rawIdempotencyKey.length > 128) {
      return fail(
        'INVALID_REQUEST',
        'header.idempotencyKey must be a non-empty string of at most 128 characters',
      );
    }
    idempotencyKey = rawIdempotencyKey;
  }

  let occurredAt: string | null = null;
  const rawOccurredAt = headerRaw['occurredAt'];
  if (rawOccurredAt !== undefined) {
    if (!isNonEmptyString(rawOccurredAt)) {
      return fail('INVALID_REQUEST', 'header.occurredAt must be a non-empty string');
    }
    occurredAt = rawOccurredAt;
  }

  const payloadRaw = raw['payload'];
  if (!isPlainObject(payloadRaw)) {
    return fail('INVALID_REQUEST', 'payload must be a JSON object');
  }

  const extraPayloadKeys = unknownKeys(payloadRaw, PAYLOAD_KEYS);
  if (extraPayloadKeys.length > 0) {
    return fail('INVALID_REQUEST', 'payload contains unsupported properties', {
      unsupportedProperties: extraPayloadKeys,
    });
  }

  const expectedParsed = parseExpected(payloadRaw['expected']);
  if (!expectedParsed.ok) {
    return expectedParsed;
  }

  const originalEventId = payloadRaw['originalEventId'];
  if (!isUuidString(originalEventId)) {
    return fail('INVALID_REQUEST', 'payload.originalEventId must be a uuid');
  }

  const positionParsed = parsePosition(payloadRaw['correctedPosition'], 'payload.correctedPosition');
  if (!positionParsed.ok) {
    return positionParsed;
  }

  const originalErrorEvidenceRevisionId = payloadRaw['originalErrorEvidenceRevisionId'];
  if (!isUuidString(originalErrorEvidenceRevisionId)) {
    return fail('INVALID_REQUEST', 'payload.originalErrorEvidenceRevisionId must be a uuid');
  }

  const completeImpactEvidenceRevisionId = payloadRaw['completeImpactEvidenceRevisionId'];
  if (!isUuidString(completeImpactEvidenceRevisionId)) {
    return fail('INVALID_REQUEST', 'payload.completeImpactEvidenceRevisionId must be a uuid');
  }

  const correctionEvidenceRevisionId = payloadRaw['correctionEvidenceRevisionId'];
  if (!isUuidString(correctionEvidenceRevisionId)) {
    return fail('INVALID_REQUEST', 'payload.correctionEvidenceRevisionId must be a uuid');
  }

  const evidenceIds = [
    originalErrorEvidenceRevisionId,
    completeImpactEvidenceRevisionId,
    correctionEvidenceRevisionId,
  ];
  if (new Set(evidenceIds).size !== evidenceIds.length) {
    return fail('INVALID_REQUEST', 'the three evidence revision identifiers must be distinct');
  }

  return {
    ok: true,
    value: {
      raw,
      header: { commandId, idempotencyKey, occurredAt },
      payload: {
        expected: expectedParsed.value,
        originalEventId,
        correctedPosition: positionParsed.value,
        originalErrorEvidenceRevisionId,
        completeImpactEvidenceRevisionId,
        correctionEvidenceRevisionId,
      },
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Handler                                                                     */
/* -------------------------------------------------------------------------- */

export interface CorrectCustodyRecordOptions {
  readonly repo?: MoldCustodyRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export class CorrectCustodyRecordHandler {
  private readonly repo: MoldCustodyRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(options: CorrectCustodyRecordOptions = {}) {
    this.repo = options.repo ?? new InMemoryMoldCustodyRepo();
    this.now = options.now ?? ((): Date => new Date());
    this.newId = options.newId ?? ((): string => randomUUID());
  }

  /** 同步入口：返回流程化结果，业务错误通过 error.code 表达，不抛异常。 */
  async handle(raw: unknown): Promise<HandlerResult> {
    const parsed = parseRequest(raw);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }

    const request = parsed.value;
    const requestDigest = sha256Hex(canonicalJson(request.raw));
    const idempotencyKey = request.header.idempotencyKey ?? request.header.commandId;

    const replay = await this.repo.getReceipt(idempotencyKey);
    if (replay !== undefined) {
      if (replay.requestDigest === requestDigest) {
        return { ok: true, response: cloneJson(replay.response) };
      }
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotency key was already used with a different request payload',
          details: { idempotencyKey },
        },
      };
    }

    const evidenceIds = [
      request.payload.originalErrorEvidenceRevisionId,
      request.payload.completeImpactEvidenceRevisionId,
      request.payload.correctionEvidenceRevisionId,
    ];

    // 端口异步化后 filter 的同步 predicate 不能 await，改为显式循环（仍逐项检查、保持原顺序）
    const missingEvidence: string[] = [];
    for (const id of evidenceIds) {
      if ((await this.repo.getEvidence(id)) === undefined) {
        missingEvidence.push(id);
      }
    }
    if (missingEvidence.length > 0) {
      return {
        ok: false,
        error: {
          code: 'EVIDENCE_NOT_FOUND',
          message: 'one or more evidence revisions do not exist',
          details: { missingEvidenceRevisionIds: missingEvidence },
        },
      };
    }

    const incompleteEvidence: string[] = [];
    for (const id of evidenceIds) {
      const revision = await this.repo.getEvidence(id);
      if (revision?.status !== 'complete') {
        incompleteEvidence.push(id);
      }
    }
    if (incompleteEvidence.length > 0) {
      return {
        ok: false,
        error: {
          code: 'EVIDENCE_INCOMPLETE',
          message: 'one or more evidence revisions are not complete',
          details: { incompleteEvidenceRevisionIds: incompleteEvidence },
        },
      };
    }

    const original = await this.repo.getEvent(request.payload.originalEventId);
    if (original === undefined) {
      return {
        ok: false,
        error: {
          code: 'ORIGINAL_EVENT_NOT_FOUND',
          message: 'original custody event does not exist',
          details: { originalEventId: request.payload.originalEventId },
        },
      };
    }

    if (original.kind === 'custody_corrected') {
      return {
        ok: false,
        error: {
          code: 'ORIGINAL_EVENT_NOT_CORRECTABLE',
          message: 'a custody_corrected event cannot itself be corrected',
          details: { originalEventId: original.eventId },
        },
      };
    }

    const previousCorrection = await this.repo.findCorrectionForOriginalEvent(original.eventId);
    if (previousCorrection !== undefined) {
      return {
        ok: false,
        error: {
          code: 'ALREADY_CORRECTED',
          message: 'original custody event has already been corrected',
          details: { existingCorrectionEventId: previousCorrection.eventId },
        },
      };
    }

    if (request.payload.expected.streamId !== original.moldId) {
      return {
        ok: false,
        error: {
          code: 'STALE_EXPECTED_REVISION',
          message: 'expected.streamId does not match the mold custody stream of the original event',
          details: {
            expectedStreamId: request.payload.expected.streamId,
            actualStreamId: original.moldId,
          },
        },
      };
    }

    const currentStreamVersion = await this.repo.currentStreamVersion(original.moldId);
    if (request.payload.expected.streamVersion !== currentStreamVersion) {
      return {
        ok: false,
        error: {
          code: 'STALE_EXPECTED_REVISION',
          message: 'expected.streamVersion does not match the current custody stream version',
          details: {
            expectedStreamVersion: request.payload.expected.streamVersion,
            currentStreamVersion,
          },
        },
      };
    }

    const committedAt = formatCommittedAt(this.now());
    const eventId = this.newId();
    const receiptId = this.newId();
    const commandRevisionId = this.newId();
    const revision = currentStreamVersion + 1;
    const correctedPosition: CustodyPosition = {
      siteId: request.payload.correctedPosition.siteId,
      locationCode: request.payload.correctedPosition.locationCode,
    };

    const event: CustodyEventRecord = {
      eventId,
      moldId: original.moldId,
      subjectId: original.subjectId,
      kind: 'custody_corrected',
      position: correctedPosition,
      revision,
      recordedAt: committedAt,
      correctedFromEventId: original.eventId,
    };

    const response: CorrectCustodyRecordResponse = {
      wireVersion: WIRE_VERSION,
      commandCode: COMMAND_CODE,
      receiptId,
      commandRevisionId,
      requestDigest,
      committedAt,
      result: {
        moldId: original.moldId,
        subjectId: original.subjectId,
        control: {
          custodyStatus: 'in_custody',
          custodianSubjectId: original.subjectId,
          position: { ...correctedPosition },
          lastEventId: eventId,
          revision,
        },
        transfer: null,
        eventId,
        eventKind: 'custody_corrected',
        financialEffect: false,
        technicalEligibilityEffect: 'unchanged',
      },
    };

    await this.repo.appendEvent(event);
    await this.repo.saveReceipt({ idempotencyKey, requestDigest, response });

    return { ok: true, response: cloneJson(response) };
  }

  /** 异步封装，便于上层以统一 await 风格编排。 */
  async execute(raw: unknown): Promise<HandlerResult> {
    return this.handle(raw);
  }
}

export function createHandler(options: CorrectCustodyRecordOptions = {}): CorrectCustodyRecordHandler {
  return new CorrectCustodyRecordHandler(options);
}

export default CorrectCustodyRecordHandler;
