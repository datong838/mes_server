/**
 * quality.releaseQuantity — normal-quality release quantity endpoint.
 *
 * Layers kept in this single file (as allowed by the task card):
 *  - handler : payload validation + orchestration + error codes
 *  - service : release decision + response building
 *  - repo    : in-memory idempotency store keyed by `baseRequest.requestId`
 *
 * Contract (frozen, read-only):
 *  request  = { schemaVersion, baseRequest, normalQualityAdmission }
 *  response = { schemaVersion, baseResult, normalQualityResult }
 */

export const SCHEMA_VERSION = 'u21-normal-consumer.design.1' as const;

export const MAX_RELEASE_QUANTITY = 1_000_000_000;
export const MAX_REQUEST_ID_LENGTH = 128;

export type ErrorCode = 'E_INVALID_ARGUMENT' | 'E_IDEMPOTENCY_CONFLICT' | 'E_INTERNAL';

export interface ServiceError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type Result<TValue, TError> =
  | { readonly ok: true; readonly value: TValue }
  | { readonly ok: false; readonly error: TError };

/** Normalised, validated command handed to the service layer. */
export interface ReleaseQuantityCommand {
  readonly requestId: string;
  readonly lotId: string;
  readonly groupVersions: Readonly<Record<string, string>>;
  readonly admissionId: string;
  readonly quantity: number;
  readonly unit: string;
  readonly inspectionId: string | null;
}

export interface BaseResult {
  readonly requestId: string;
  readonly lotId: string;
  readonly status: 'RELEASED';
  readonly releasedQuantity: number;
  readonly unit: string;
  readonly releasedAt: string;
}

export interface NormalQualityResult {
  readonly admissionId: string;
  readonly inspectionId: string | null;
  readonly accepted: true;
  readonly releasedQuantity: number;
  readonly unit: string;
  readonly message: string;
}

export interface ReleaseQuantityResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly baseResult: BaseResult;
  readonly normalQualityResult: NormalQualityResult;
}

/* ------------------------------------------------------------------ */
/* validation helpers                                                 */
/* ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalid(
  message: string,
  details?: Record<string, unknown>,
): { readonly ok: false; readonly error: ServiceError } {
  const error: ServiceError =
    details === undefined
      ? { code: 'E_INVALID_ARGUMENT', message }
      : { code: 'E_INVALID_ARGUMENT', message, details };
  return { ok: false, error };
}

const REQUEST_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'baseRequest',
  'normalQualityAdmission',
]);

/**
 * Validates the raw payload against the frozen request contract and
 * normalises it into a `ReleaseQuantityCommand`.
 */
export function parseReleaseQuantityRequest(
  raw: unknown,
): Result<ReleaseQuantityCommand, ServiceError> {
  if (!isPlainObject(raw)) {
    return invalid('request body must be a JSON object');
  }

  const unknownKeys = Object.keys(raw).filter((key) => !REQUEST_TOP_LEVEL_KEYS.has(key));
  if (unknownKeys.length > 0) {
    return invalid('request body contains properties that are not allowed', { unknownKeys });
  }

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    return invalid(`schemaVersion must be "${SCHEMA_VERSION}"`, {
      received: raw.schemaVersion,
    });
  }

  const baseRequest = raw.baseRequest;
  if (!isPlainObject(baseRequest)) {
    return invalid('baseRequest must be an object');
  }

  const rawRequestId = baseRequest.requestId;
  if (!isNonEmptyString(rawRequestId)) {
    return invalid('baseRequest.requestId must be a non-empty string');
  }
  if (rawRequestId.trim().length > MAX_REQUEST_ID_LENGTH) {
    return invalid(
      `baseRequest.requestId must be at most ${MAX_REQUEST_ID_LENGTH} characters`,
      { length: rawRequestId.trim().length },
    );
  }

  let lotId = '';
  if (baseRequest.lotId !== undefined) {
    if (!isNonEmptyString(baseRequest.lotId)) {
      return invalid('baseRequest.lotId must be a non-empty string');
    }
    lotId = baseRequest.lotId.trim();
  }

  let groupVersions: Record<string, string> = {};
  if (baseRequest.groupVersions !== undefined) {
    if (!isPlainObject(baseRequest.groupVersions)) {
      return invalid('baseRequest.groupVersions must be an object');
    }
    const normalised: Record<string, string> = {};
    for (const [key, value] of Object.entries(baseRequest.groupVersions)) {
      if (key.trim().length === 0 || !isNonEmptyString(value)) {
        return invalid(
          'baseRequest.groupVersions must map non-empty keys to non-empty strings',
          { key },
        );
      }
      normalised[key.trim()] = value.trim();
    }
    groupVersions = normalised;
  }

  const admission = raw.normalQualityAdmission;
  if (!isPlainObject(admission)) {
    return invalid('normalQualityAdmission must be an object');
  }

  const rawAdmissionId = admission.admissionId;
  if (!isNonEmptyString(rawAdmissionId)) {
    return invalid('normalQualityAdmission.admissionId must be a non-empty string');
  }

  const quantity = admission.quantity;
  if (typeof quantity !== 'number' || !Number.isFinite(quantity)) {
    return invalid('normalQualityAdmission.quantity must be a finite number');
  }
  if (quantity <= 0) {
    return invalid('normalQualityAdmission.quantity must be greater than 0', { quantity });
  }
  if (quantity > MAX_RELEASE_QUANTITY) {
    return invalid('normalQualityAdmission.quantity exceeds the allowed maximum', {
      quantity,
      max: MAX_RELEASE_QUANTITY,
    });
  }

  let unit = 'PCS';
  if (admission.unit !== undefined) {
    if (!isNonEmptyString(admission.unit)) {
      return invalid('normalQualityAdmission.unit must be a non-empty string');
    }
    unit = admission.unit.trim();
  }

  let inspectionId: string | null = null;
  if (admission.inspectionId !== undefined) {
    if (!isNonEmptyString(admission.inspectionId)) {
      return invalid('normalQualityAdmission.inspectionId must be a non-empty string');
    }
    inspectionId = admission.inspectionId.trim();
  }

  return {
    ok: true,
    value: {
      requestId: rawRequestId.trim(),
      lotId,
      groupVersions,
      admissionId: rawAdmissionId.trim(),
      quantity,
      unit,
      inspectionId,
    },
  };
}

/* ------------------------------------------------------------------ */
/* repo layer (in-memory idempotency store)                           */
/* ------------------------------------------------------------------ */

export interface StoredRelease {
  readonly fingerprint: string;
  readonly response: ReleaseQuantityResponse;
}

export interface ReleaseQuantityRepo {
  find(requestId: string): StoredRelease | undefined;
  save(requestId: string, record: StoredRelease): void;
  size(): number;
}

export function createInMemoryReleaseQuantityRepo(): ReleaseQuantityRepo {
  const store = new Map<string, StoredRelease>();
  return {
    find(requestId: string): StoredRelease | undefined {
      return store.get(requestId);
    },
    save(requestId: string, record: StoredRelease): void {
      store.set(requestId, record);
    },
    size(): number {
      return store.size;
    },
  };
}

/** Deterministic serialisation used to detect payload drift for a requestId. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const body = keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',');
  return `{${body}}`;
}

/* ------------------------------------------------------------------ */
/* handler layer                                                      */
/* ------------------------------------------------------------------ */

export interface HandlerSuccess {
  readonly ok: true;
  readonly status: 200;
  readonly replayed: boolean;
  readonly body: ReleaseQuantityResponse;
}

export interface HandlerFailure {
  readonly ok: false;
  readonly status: 400 | 409 | 500;
  readonly body: ServiceError;
}

export type HandlerOutcome = HandlerSuccess | HandlerFailure;

export interface ReleaseQuantityHandler {
  readonly repo: ReleaseQuantityRepo;
  handle(raw: unknown): HandlerOutcome;
}

export interface ReleaseQuantityHandlerOptions {
  readonly repo?: ReleaseQuantityRepo;
  readonly now?: () => string;
}

export function createReleaseQuantityHandler(
  options: ReleaseQuantityHandlerOptions = {},
): ReleaseQuantityHandler {
  const repo = options.repo ?? createInMemoryReleaseQuantityRepo();
  const now = options.now ?? (() => new Date().toISOString());

  function buildResponse(
    command: ReleaseQuantityCommand,
    releasedAt: string,
  ): ReleaseQuantityResponse {
    return {
      schemaVersion: SCHEMA_VERSION,
      baseResult: {
        requestId: command.requestId,
        lotId: command.lotId,
        status: 'RELEASED',
        releasedQuantity: command.quantity,
        unit: command.unit,
        releasedAt,
      },
      normalQualityResult: {
        admissionId: command.admissionId,
        inspectionId: command.inspectionId,
        accepted: true,
        releasedQuantity: command.quantity,
        unit: command.unit,
        message: `released ${command.quantity} ${command.unit} for admission ${command.admissionId}`,
      },
    };
  }

  function handle(raw: unknown): HandlerOutcome {
    const parsed = parseReleaseQuantityRequest(raw);
    if (!parsed.ok) {
      return { ok: false, status: 400, body: parsed.error };
    }

    const command = parsed.value;
    const fingerprint = stableStringify(command);
    const existing = repo.find(command.requestId);

    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        return {
          ok: false,
          status: 409,
          body: {
            code: 'E_IDEMPOTENCY_CONFLICT',
            message: `requestId "${command.requestId}" was already used with a different payload`,
            details: { requestId: command.requestId },
          },
        };
      }
      return { ok: true, status: 200, replayed: true, body: existing.response };
    }

    const response = buildResponse(command, now());
    repo.save(command.requestId, { fingerprint, response });
    return { ok: true, status: 200, replayed: false, body: response };
  }

  return { repo, handle };
}

const defaultHandler = createReleaseQuantityHandler();

/** Module-level entry point, backed by the shared in-memory store. */
export function handleReleaseQuantity(raw: unknown): HandlerOutcome {
  return defaultHandler.handle(raw);
}

export const releaseQuantityRepo: ReleaseQuantityRepo = defaultHandler.repo;
