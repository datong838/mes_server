/**
 * mold.reconcileCustody (module M-mold / domain mold)
 *
 * Frozen contract (read only):
 *   cloud/contracts/schemas/mold.reconcileCustody.request.schema.json
 *   cloud/contracts/schemas/mold.reconcileCustody.response.schema.json
 *
 * Layering inside this file:
 *   handler -> input validation + orchestration + explicit error codes
 *   service -> custody business rules (bootstrap / existing reconcile)
 *   repo    -> in-memory custody state + receipt storage (idempotent replay)
 */
import { createHash, randomUUID } from 'node:crypto';

export const WIRE_VERSION = 'u22-mold-custody.design.1' as const;
export const COMMAND_CODE = 'mold.reconcileCustody' as const;
/** signed 64-bit upper bound accepted by the lock kernel */
export const MOLD_VERSION_LIMIT = 9223372036854775807n;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MOLD_VERSION_PATTERN = /^[1-9][0-9]*$/;

export type ReconcileMode = 'bootstrap' | 'existing';
export type CustodyEventKind = 'custody_initialized' | 'custody_reconciled';
export type CustodyState = 'initialized' | 'reconciled';

export type MoldReconcileCustodyErrorCode =
  | 'INVALID_REQUEST'
  | 'WIRE_VERSION_MISMATCH'
  | 'COMMAND_CODE_MISMATCH'
  | 'UNSUPPORTED_MODE'
  | 'CUSTODY_ALREADY_INITIALIZED'
  | 'CUSTODY_NOT_INITIALIZED'
  | 'EXPECTED_STATE_MISMATCH'
  | 'UNKNOWN_KEY_MISMATCH'
  | 'UNRESOLVED_TRANSFER_MISMATCH';

export class MoldReconcileCustodyError extends Error {
  readonly code: MoldReconcileCustodyErrorCode;
  readonly status: number;
  readonly path: string | undefined;

  constructor(code: MoldReconcileCustodyErrorCode, status: number, message: string, path?: string) {
    super(message);
    this.name = 'MoldReconcileCustodyError';
    this.code = code;
    this.status = status;
    this.path = path;
  }
}

export interface CustodyControl {
  readonly moldId: string;
  readonly revisionId: string;
  readonly moldVersion: string;
  readonly custodyState: CustodyState;
  readonly unknownKey: string | null;
  readonly unresolvedTransferId: string | null;
  readonly observedPosition: Record<string, unknown>;
  readonly confirmedAt: string;
}

export interface ReconcileCustodyResult {
  readonly moldId: string;
  readonly subjectId: string;
  readonly control: CustodyControl;
  readonly transfer: null;
  readonly eventId: string;
  readonly eventKind: CustodyEventKind;
  readonly financialEffect: false;
  readonly technicalEligibilityEffect: 'unchanged';
}

export interface ReconcileCustodyResponse {
  readonly wireVersion: typeof WIRE_VERSION;
  readonly commandCode: typeof COMMAND_CODE;
  readonly receiptId: string;
  readonly commandRevisionId: string;
  readonly requestDigest: string;
  readonly committedAt: string;
  readonly result: ReconcileCustodyResult;
}

export interface CommandSuccess {
  readonly ok: true;
  readonly response: ReconcileCustodyResponse;
}

export interface CommandFailure {
  readonly ok: false;
  readonly error: {
    readonly code: MoldReconcileCustodyErrorCode;
    readonly status: number;
    readonly message: string;
    readonly path: string | null;
  };
}

export type CommandOutcome = CommandSuccess | CommandFailure;

interface ParsedHeader {
  readonly requestId: string;
  readonly moldId: string;
  readonly subjectId: string;
}

interface BootstrapPayload {
  readonly mode: 'bootstrap';
  readonly moldVersion: string;
  readonly noControlEvidenceRevisionId: string;
  readonly confirmedPosition: Record<string, unknown>;
  readonly confirmation: Record<string, unknown>;
  readonly independentConfirmationRevisionId: string;
}

interface ExistingPayload {
  readonly mode: 'existing';
  readonly expectedRevisionId: string | null;
  readonly observedPosition: Record<string, unknown>;
  readonly confirmation: Record<string, unknown>;
  readonly independentConfirmationRevisionId: string;
  readonly originalUnknownKey: string | null;
  readonly unresolvedTransferId: string | null;
}

type ParsedPayload = BootstrapPayload | ExistingPayload;

interface ParsedRequest {
  readonly header: ParsedHeader;
  readonly payload: ParsedPayload;
}

export interface CustodyRecord {
  readonly moldId: string;
  readonly subjectId: string;
  readonly revisionId: string;
  readonly moldVersion: string;
  readonly custodyState: CustodyState;
  readonly unknownKey: string | null;
  readonly unresolvedTransferId: string | null;
  readonly observedPosition: Record<string, unknown>;
  readonly confirmedAt: string;
}

function cloneResponse(response: ReconcileCustodyResponse): ReconcileCustodyResponse {
  const result = response.result;
  const control = result.control;
  return {
    ...response,
    result: {
      ...result,
      control: {
        ...control,
        observedPosition: { ...control.observedPosition },
      },
    },
  };
}

/** repo layer: custody state + receipt log keyed by (moldId, requestDigest) */
export class MoldCustodyRepo {
  private readonly custodyByMold = new Map<string, CustodyRecord>();
  private readonly receiptsByDigest = new Map<string, ReconcileCustodyResponse>();

  findCustody(moldId: string): CustodyRecord | undefined {
    const record = this.custodyByMold.get(moldId);
    if (!record) {
      return undefined;
    }
    return { ...record, observedPosition: { ...record.observedPosition } };
  }

  saveCustody(record: CustodyRecord): CustodyRecord {
    const stored: CustodyRecord = { ...record, observedPosition: { ...record.observedPosition } };
    this.custodyByMold.set(stored.moldId, stored);
    return { ...stored, observedPosition: { ...stored.observedPosition } };
  }

  findReceipt(moldId: string, requestDigest: string): ReconcileCustodyResponse | undefined {
    const receipt = this.receiptsByDigest.get(moldId + ':' + requestDigest);
    return receipt ? cloneResponse(receipt) : undefined;
  }

  saveReceipt(moldId: string, requestDigest: string, response: ReconcileCustodyResponse): void {
    this.receiptsByDigest.set(moldId + ':' + requestDigest, cloneResponse(response));
  }

  reset(): void {
    this.custodyByMold.clear();
    this.receiptsByDigest.clear();
  }
}

export const defaultMoldCustodyRepo = new MoldCustodyRepo();

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    case 'boolean':
      return value ? 'true' : 'false';
    case 'bigint':
      return JSON.stringify(value.toString());
    case 'object': {
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      const parts: string[] = [];
      for (const key of keys) {
        parts.push(JSON.stringify(key) + ':' + canonicalJson(record[key]));
      }
      return '{' + parts.join(',') + '}';
    }
    default:
      return 'null';
  }
}

function digestOf(request: unknown): string {
  return createHash('sha256').update(canonicalJson(request), 'utf8').digest('hex');
}

function nowMicroseconds(): string {
  const iso = new Date().toISOString();
  return iso.replace(/\.(\d{3})Z$/, '.$1000Z');
}

function invalid(path: string, message: string): MoldReconcileCustodyError {
  return new MoldReconcileCustodyError('INVALID_REQUEST', 400, message, path);
}

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(path, path + ' must be an object');
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    throw invalid(path, path + ' must be a string');
  }
  return value;
}

function requireNonEmptyString(value: unknown, path: string): string {
  const text = requireString(value, path);
  if (text.length === 0) {
    throw invalid(path, path + ' must not be empty');
  }
  return text;
}

function requireUuid(value: unknown, path: string): string {
  const text = requireString(value, path);
  if (!UUID_PATTERN.test(text)) {
    throw invalid(path, path + ' must be a UUID');
  }
  return text;
}

function requireNullableString(value: unknown, path: string): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  throw invalid(path, path + ' must be null or a non-empty string');
}

function requireNullableUuid(value: unknown, path: string): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value === 'string' && UUID_PATTERN.test(value)) {
    return value;
  }
  throw invalid(path, path + ' must be null or a UUID');
}

function requireMoldVersion(value: unknown, path: string): string {
  const text = requireString(value, path);
  if (!MOLD_VERSION_PATTERN.test(text)) {
    throw invalid(path, path + ' must be a positive BIGINT decimal string');
  }
  let parsed: bigint;
  try {
    parsed = BigInt(text);
  } catch {
    throw invalid(path, path + ' must be a positive BIGINT decimal string');
  }
  if (parsed > MOLD_VERSION_LIMIT) {
    throw invalid(path, path + ' exceeds the signed 64-bit range');
  }
  return text;
}

function assertNoUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw invalid(path + '.' + key, path + '.' + key + ' is not allowed');
    }
  }
}

function parseHeader(value: unknown): ParsedHeader {
  const header = requireObject(value, 'header');
  return {
    requestId: requireNonEmptyString(header['requestId'], 'header.requestId'),
    moldId: requireUuid(header['moldId'], 'header.moldId'),
    subjectId: requireUuid(header['subjectId'], 'header.subjectId'),
  };
}

function parseBootstrapPayload(payload: Record<string, unknown>): BootstrapPayload {
  assertNoUnknownKeys(
    payload,
    [
      'mode',
      'moldVersion',
      'noControlEvidenceRevisionId',
      'confirmedPosition',
      'confirmation',
      'independentConfirmationRevisionId',
    ],
    'payload',
  );
  return {
    mode: 'bootstrap',
    moldVersion: requireMoldVersion(payload['moldVersion'], 'payload.moldVersion'),
    noControlEvidenceRevisionId: requireUuid(payload['noControlEvidenceRevisionId'], 'payload.noControlEvidenceRevisionId'),
    confirmedPosition: requireObject(payload['confirmedPosition'], 'payload.confirmedPosition'),
    confirmation: requireObject(payload['confirmation'], 'payload.confirmation'),
    independentConfirmationRevisionId: requireUuid(
      payload['independentConfirmationRevisionId'],
      'payload.independentConfirmationRevisionId',
    ),
  };
}

function parseExistingPayload(payload: Record<string, unknown>): ExistingPayload {
  assertNoUnknownKeys(
    payload,
    [
      'mode',
      'expected',
      'observedPosition',
      'confirmation',
      'independentConfirmationRevisionId',
      'originalUnknownKey',
      'unresolvedTransferId',
    ],
    'payload',
  );
  const expected = requireObject(payload['expected'], 'payload.expected');
  const rawExpectedRevision = expected['revisionId'];
  const expectedRevisionId =
    rawExpectedRevision === undefined || rawExpectedRevision === null
      ? null
      : requireNonEmptyString(rawExpectedRevision, 'payload.expected.revisionId');
  return {
    mode: 'existing',
    expectedRevisionId,
    observedPosition: requireObject(payload['observedPosition'], 'payload.observedPosition'),
    confirmation: requireObject(payload['confirmation'], 'payload.confirmation'),
    independentConfirmationRevisionId: requireUuid(
      payload['independentConfirmationRevisionId'],
      'payload.independentConfirmationRevisionId',
    ),
    originalUnknownKey: requireNullableString(payload['originalUnknownKey'], 'payload.originalUnknownKey'),
    unresolvedTransferId: requireNullableUuid(payload['unresolvedTransferId'], 'payload.unresolvedTransferId'),
  };
}

function parsePayload(value: unknown): ParsedPayload {
  const payload = requireObject(value, 'payload');
  const mode = payload['mode'];
  if (mode === 'bootstrap') {
    return parseBootstrapPayload(payload);
  }
  if (mode === 'existing') {
    return parseExistingPayload(payload);
  }
  throw new MoldReconcileCustodyError(
    'UNSUPPORTED_MODE',
    400,
    'payload.mode must be one of bootstrap | existing',
    'payload.mode',
  );
}

function parseRequest(input: unknown): ParsedRequest {
  const request = requireObject(input, 'request');
  assertNoUnknownKeys(request, ['wireVersion', 'commandCode', 'header', 'payload'], 'request');
  if (request['wireVersion'] !== WIRE_VERSION) {
    throw new MoldReconcileCustodyError(
      'WIRE_VERSION_MISMATCH',
      400,
      'wireVersion must be ' + WIRE_VERSION,
      'wireVersion',
    );
  }
  if (request['commandCode'] !== COMMAND_CODE) {
    throw new MoldReconcileCustodyError(
      'COMMAND_CODE_MISMATCH',
      400,
      'commandCode must be ' + COMMAND_CODE,
      'commandCode',
    );
  }
  return {
    header: parseHeader(request['header']),
    payload: parsePayload(request['payload']),
  };
}

function reconcileCustody(
  parsed: ParsedRequest,
  requestDigest: string,
  repo: MoldCustodyRepo,
): ReconcileCustodyResponse {
  const header = parsed.header;
  const payload = parsed.payload;

  const replayed = repo.findReceipt(header.moldId, requestDigest);
  if (replayed) {
    return replayed;
  }

  const committedAt = nowMicroseconds();
  let record: CustodyRecord;
  let eventKind: CustodyEventKind;

  if (payload.mode === 'bootstrap') {
    const existing = repo.findCustody(header.moldId);
    if (existing) {
      throw new MoldReconcileCustodyError(
        'CUSTODY_ALREADY_INITIALIZED',
        409,
        'custody for mold ' + header.moldId + ' is already initialized at revision ' + existing.revisionId,
        'header.moldId',
      );
    }
    record = {
      moldId: header.moldId,
      subjectId: header.subjectId,
      revisionId: randomUUID(),
      moldVersion: payload.moldVersion,
      custodyState: 'initialized',
      unknownKey: null,
      unresolvedTransferId: null,
      observedPosition: { ...payload.confirmedPosition },
      confirmedAt: committedAt,
    };
    eventKind = 'custody_initialized';
  } else {
    const existing = repo.findCustody(header.moldId);
    if (!existing) {
      throw new MoldReconcileCustodyError(
        'CUSTODY_NOT_INITIALIZED',
        404,
        'custody for mold ' + header.moldId + ' has not been initialized',
        'header.moldId',
      );
    }
    if (payload.expectedRevisionId !== null && payload.expectedRevisionId !== existing.revisionId) {
      throw new MoldReconcileCustodyError(
        'EXPECTED_STATE_MISMATCH',
        409,
        'expected custody revision ' + payload.expectedRevisionId + ' but current revision is ' + existing.revisionId,
        'payload.expected.revisionId',
      );
    }
    if (payload.originalUnknownKey !== existing.unknownKey) {
      throw new MoldReconcileCustodyError(
        'UNKNOWN_KEY_MISMATCH',
        409,
        'originalUnknownKey does not match the recorded unknown key',
        'payload.originalUnknownKey',
      );
    }
    if (payload.unresolvedTransferId !== null && payload.unresolvedTransferId !== existing.unresolvedTransferId) {
      throw new MoldReconcileCustodyError(
        'UNRESOLVED_TRANSFER_MISMATCH',
        409,
        'unresolvedTransferId ' + payload.unresolvedTransferId + ' is not the recorded unresolved transfer',
        'payload.unresolvedTransferId',
      );
    }
    record = {
      moldId: existing.moldId,
      subjectId: existing.subjectId,
      revisionId: randomUUID(),
      moldVersion: existing.moldVersion,
      custodyState: 'reconciled',
      unknownKey: payload.originalUnknownKey,
      unresolvedTransferId:
        payload.unresolvedTransferId === null ? existing.unresolvedTransferId : payload.unresolvedTransferId,
      observedPosition: { ...payload.observedPosition },
      confirmedAt: committedAt,
    };
    eventKind = 'custody_reconciled';
  }

  const stored = repo.saveCustody(record);

  const response: ReconcileCustodyResponse = {
    wireVersion: WIRE_VERSION,
    commandCode: COMMAND_CODE,
    receiptId: randomUUID(),
    commandRevisionId: randomUUID(),
    requestDigest,
    committedAt,
    result: {
      moldId: stored.moldId,
      subjectId: stored.subjectId,
      control: {
        moldId: stored.moldId,
        revisionId: stored.revisionId,
        moldVersion: stored.moldVersion,
        custodyState: stored.custodyState,
        unknownKey: stored.unknownKey,
        unresolvedTransferId: stored.unresolvedTransferId,
        observedPosition: stored.observedPosition,
        confirmedAt: stored.confirmedAt,
      },
      transfer: null,
      eventId: randomUUID(),
      eventKind,
      financialEffect: false,
      technicalEligibilityEffect: 'unchanged',
    },
  };

  repo.saveReceipt(header.moldId, requestDigest, response);
  return response;
}

function toFailure(error: unknown): CommandFailure {
  if (error instanceof MoldReconcileCustodyError) {
    return {
      ok: false,
      error: {
        code: error.code,
        status: error.status,
        message: error.message,
        path: error.path ?? null,
      },
    };
  }
  throw error;
}

/** handler layer: validate, orchestrate, map errors to explicit codes */
export function handleMoldReconcileCustody(
  input: unknown,
  repo: MoldCustodyRepo = defaultMoldCustodyRepo,
): CommandOutcome {
  let parsed: ParsedRequest;
  try {
    parsed = parseRequest(input);
  } catch (error) {
    return toFailure(error);
  }

  const requestDigest = digestOf(input);
  try {
    return { ok: true, response: reconcileCustody(parsed, requestDigest, repo) };
  } catch (error) {
    return toFailure(error);
  }
}
