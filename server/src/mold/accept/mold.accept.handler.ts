const SCHEMA_VERSION = 'u21-normal-consumer.design.1' as const;

export type PlainRecord = Record<string, unknown>;

const REQUEST_KEYS = new Set(['schemaVersion', 'baseRequest', 'normalQualityAdmission']);

export type MoldAcceptErrorCode =
  | 'INVALID_REQUEST'
  | 'UNKNOWN_FIELD'
  | 'MISSING_FIELD'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'IDEMPOTENCY_CONFLICT'
  | 'QUALITY_REJECTED';

export class MoldAcceptError extends Error {
  public readonly code: MoldAcceptErrorCode;
  public readonly status: number;

  public constructor(code: MoldAcceptErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'MoldAcceptError';
    this.code = code;
    this.status = status;
  }
}

export interface MoldAcceptRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  baseRequest: PlainRecord;
  normalQualityAdmission: PlainRecord;
}

export interface MoldAcceptBaseResult {
  accepted: true;
  acceptanceId: string;
  moldId: string;
  acceptedAt: string;
}

export interface MoldAcceptNormalQualityResult {
  admitted: true;
  qualityRecordId: string;
  checkedAt: string;
}

export interface MoldAcceptResponse {
  schemaVersion: typeof SCHEMA_VERSION;
  baseResult: MoldAcceptBaseResult;
  normalQualityResult: MoldAcceptNormalQualityResult;
}

export interface AcceptanceRecord {
  key: string;
  fingerprint: string;
  response: MoldAcceptResponse;
}

export interface AcceptanceRepository {
  get(key: string): AcceptanceRecord | undefined;
  set(key: string, record: AcceptanceRecord): void;
}

export interface AcceptMoldDeps {
  now?: () => Date;
  repository?: AcceptanceRepository;
}

export interface MoldAcceptHandlerOptions {
  now?: () => Date;
  repository?: AcceptanceRepository;
}

function isPlainRecord(value: unknown): value is PlainRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateMoldAcceptRequest(input: unknown): MoldAcceptRequest {
  if (!isPlainRecord(input)) {
    throw new MoldAcceptError('INVALID_REQUEST', 'request must be a JSON object', 400);
  }

  for (const key of Object.keys(input)) {
    if (!REQUEST_KEYS.has(key)) {
      throw new MoldAcceptError('UNKNOWN_FIELD', `unknown request field: ${key}`, 400);
    }
  }

  if (!Object.prototype.hasOwnProperty.call(input, 'schemaVersion')) {
    throw new MoldAcceptError('MISSING_FIELD', 'schemaVersion is required', 400);
  }
  if (input.schemaVersion !== SCHEMA_VERSION) {
    throw new MoldAcceptError('UNSUPPORTED_SCHEMA_VERSION', `schemaVersion must be ${SCHEMA_VERSION}`, 400);
  }

  const baseRequest = input.baseRequest;
  if (baseRequest === undefined) {
    throw new MoldAcceptError('MISSING_FIELD', 'baseRequest is required', 400);
  }
  if (!isPlainRecord(baseRequest)) {
    throw new MoldAcceptError('INVALID_REQUEST', 'baseRequest must be an object', 400);
  }

  const normalQualityAdmission = input.normalQualityAdmission;
  if (normalQualityAdmission === undefined) {
    throw new MoldAcceptError('MISSING_FIELD', 'normalQualityAdmission is required', 400);
  }
  if (!isPlainRecord(normalQualityAdmission)) {
    throw new MoldAcceptError('INVALID_REQUEST', 'normalQualityAdmission must be an object', 400);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    baseRequest,
    normalQualityAdmission,
  };
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'string') {
    return JSON.stringify(value) ?? 'null';
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(String(value)) ?? 'null';
}

function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function readString(record: PlainRecord, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function deriveIdempotencyKey(request: MoldAcceptRequest, fingerprint: string): string {
  const explicit = readString(request.baseRequest, ['idempotencyKey', 'requestId', 'requestNo']);
  if (explicit !== undefined) {
    return `explicit:${explicit}`;
  }
  const mold = readString(request.baseRequest, ['moldId', 'moldCode', 'moldNo', 'id']) ?? 'mold';
  return `auto:${mold}:${fingerprint}`;
}

function evaluateQualityAdmission(admission: PlainRecord): boolean {
  const flagKeys = ['passed', 'qualified', 'admitted'] as const;
  for (const key of flagKeys) {
    const value = admission[key];
    if (typeof value === 'boolean') {
      return value;
    }
  }

  const status = readString(admission, ['result', 'qualityResult', 'inspectionResult', 'status', 'qualityStatus', 'admissionStatus']);
  if (status === undefined) {
    return true;
  }

  const normalized = status.toUpperCase();
  return !['FAIL', 'FAILED', 'REJECTED', 'NG', 'UNQUALIFIED', 'DENIED'].includes(normalized);
}

function cloneMoldAcceptResponse(response: MoldAcceptResponse): MoldAcceptResponse {
  return {
    schemaVersion: response.schemaVersion,
    baseResult: { ...response.baseResult },
    normalQualityResult: { ...response.normalQualityResult },
  };
}

export function createInMemoryAcceptanceRepository(): AcceptanceRepository {
  const records = new Map<string, AcceptanceRecord>();
  return {
    get(key: string): AcceptanceRecord | undefined {
      return records.get(key);
    },
    set(key: string, record: AcceptanceRecord): void {
      records.set(key, record);
    },
  };
}

const defaultRepository = createInMemoryAcceptanceRepository();

export function acceptMold(input: unknown, deps: AcceptMoldDeps = {}): MoldAcceptResponse {
  const request = validateMoldAcceptRequest(input);
  const repository = deps.repository ?? defaultRepository;
  const now = deps.now ?? (() => new Date());
  const requestFingerprint = fnv1a(stableStringify(request));
  const idempotencyKey = deriveIdempotencyKey(request, requestFingerprint);

  const existing = repository.get(idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== requestFingerprint) {
      throw new MoldAcceptError(
        'IDEMPOTENCY_CONFLICT',
        'the same idempotency key was used with a different request payload',
        409,
      );
    }
    return cloneMoldAcceptResponse(existing.response);
  }

  if (!evaluateQualityAdmission(request.normalQualityAdmission)) {
    throw new MoldAcceptError('QUALITY_REJECTED', 'normal quality admission did not pass', 422);
  }

  const acceptedAt = now().toISOString();
  const moldId = readString(request.baseRequest, ['moldId', 'moldCode', 'moldNo', 'id']) ?? 'UNKNOWN';
  const acceptanceId = `MA-${fnv1a(`${idempotencyKey}:${requestFingerprint}:acceptance`)}`;
  const qualityRecordId = `MQ-${fnv1a(`${idempotencyKey}:${requestFingerprint}:quality`)}`;

  const response: MoldAcceptResponse = {
    schemaVersion: SCHEMA_VERSION,
    baseResult: {
      accepted: true,
      acceptanceId,
      moldId,
      acceptedAt,
    },
    normalQualityResult: {
      admitted: true,
      qualityRecordId,
      checkedAt: acceptedAt,
    },
  };

  repository.set(idempotencyKey, {
    key: idempotencyKey,
    fingerprint: requestFingerprint,
    response: cloneMoldAcceptResponse(response),
  });

  return cloneMoldAcceptResponse(response);
}

export function createMoldAcceptHandler(options: MoldAcceptHandlerOptions = {}): (request: unknown) => MoldAcceptResponse {
  const repository = options.repository ?? createInMemoryAcceptanceRepository();
  const deps: AcceptMoldDeps = { repository };
  if (options.now !== undefined) {
    deps.now = options.now;
  }
  return (request: unknown) => acceptMold(request, deps);
}

export const handleMoldAccept = createMoldAcceptHandler();
