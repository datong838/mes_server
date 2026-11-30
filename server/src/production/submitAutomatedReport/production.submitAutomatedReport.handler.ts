import { randomUUID } from 'node:crypto';

export type AutomatedReportStatus = 'accepted' | 'duplicate';

export interface SubmitAutomatedReportRequest {
  reportId: string;
  lineId: string;
  stationId: string;
  productCode: string;
  producedQty: number;
  defectQty: number;
  reportedAt: string;
  source: string;
  payload?: Record<string, unknown>;
}

export interface SubmitAutomatedReportResponse {
  submissionId: string;
  reportId: string;
  status: AutomatedReportStatus;
  acceptedAt: string;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_QUANTITY'
  | 'INVALID_TIMESTAMP'
  | 'CONFLICT';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface AutomatedReportRecord {
  submissionId: string;
  reportId: string;
  lineId: string;
  stationId: string;
  productCode: string;
  producedQty: number;
  defectQty: number;
  reportedAt: string;
  source: string;
  payload: Record<string, unknown> | null;
  acceptedAt: string;
}

export interface AutomatedReportRepo {
  findByReportId(reportId: string): Promise<AutomatedReportRecord | null>;
  insert(record: AutomatedReportRecord): Promise<void>;
}

export interface SubmitAutomatedReportDeps {
  repo: AutomatedReportRepo;
  newId?: () => string;
  now?: () => Date;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function fail(code: HandlerErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  const error: HandlerError = details === undefined ? { code, message } : { code, message, details };
  return { ok: false, error };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseTimestamp(v: unknown): number | null {
  if (typeof v !== 'string' || v.trim().length === 0) {
    return null;
  }
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

export function validateSubmitAutomatedReportRequest(
  input: unknown,
): HandlerResult<SubmitAutomatedReportRequest> {
  if (!isPlainObject(input)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }

  const required: Array<keyof SubmitAutomatedReportRequest> = [
    'reportId',
    'lineId',
    'stationId',
    'productCode',
    'source',
  ];
  for (const key of required) {
    if (!isNonEmptyString(input[key])) {
      return fail('MISSING_FIELD', `field '${key}' is required and must be a non-empty string`, {
        field: key,
      });
    }
  }

  const producedQty = input['producedQty'];
  const defectQty = input['defectQty'];
  if (!isFiniteNumber(producedQty) || producedQty < 0 || !Number.isInteger(producedQty)) {
    return fail('INVALID_QUANTITY', "field 'producedQty' must be a non-negative integer", {
      field: 'producedQty',
    });
  }
  if (!isFiniteNumber(defectQty) || defectQty < 0 || !Number.isInteger(defectQty)) {
    return fail('INVALID_QUANTITY', "field 'defectQty' must be a non-negative integer", {
      field: 'defectQty',
    });
  }
  if (defectQty > producedQty) {
    return fail('INVALID_QUANTITY', "field 'defectQty' must not exceed 'producedQty'", {
      field: 'defectQty',
    });
  }

  const reportedAtMs = parseTimestamp(input['reportedAt']);
  if (reportedAtMs === null) {
    return fail('INVALID_TIMESTAMP', "field 'reportedAt' must be a valid ISO timestamp", {
      field: 'reportedAt',
    });
  }

  const rawPayload = input['payload'];
  let payload: Record<string, unknown> | undefined;
  if (rawPayload === undefined || rawPayload === null) {
    payload = undefined;
  } else if (isPlainObject(rawPayload)) {
    payload = rawPayload;
  } else {
    return fail('INVALID_ARGUMENT', "field 'payload' must be an object when provided", {
      field: 'payload',
    });
  }

  const request: SubmitAutomatedReportRequest = {
    reportId: input['reportId'] as string,
    lineId: input['lineId'] as string,
    stationId: input['stationId'] as string,
    productCode: input['productCode'] as string,
    producedQty,
    defectQty,
    reportedAt: input['reportedAt'] as string,
    source: input['source'] as string,
  };
  if (payload !== undefined) {
    request.payload = payload;
  }
  return { ok: true, value: request };
}

export async function submitAutomatedReport(
  deps: SubmitAutomatedReportDeps,
  input: unknown,
): Promise<HandlerResult<SubmitAutomatedReportResponse>> {
  const validated = validateSubmitAutomatedReportRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  const existing = await deps.repo.findByReportId(req.reportId);
  if (existing !== null) {
    const duplicate: SubmitAutomatedReportResponse = {
      submissionId: existing.submissionId,
      reportId: existing.reportId,
      status: 'duplicate',
      acceptedAt: existing.acceptedAt,
    };
    return { ok: true, value: duplicate };
  }

  const acceptedAt = now().toISOString();
  const record: AutomatedReportRecord = {
    submissionId: newId(),
    reportId: req.reportId,
    lineId: req.lineId,
    stationId: req.stationId,
    productCode: req.productCode,
    producedQty: req.producedQty,
    defectQty: req.defectQty,
    reportedAt: req.reportedAt,
    source: req.source,
    payload: req.payload ?? null,
    acceptedAt,
  };

  await deps.repo.insert(record);

  const response: SubmitAutomatedReportResponse = {
    submissionId: record.submissionId,
    reportId: record.reportId,
    status: 'accepted',
    acceptedAt: record.acceptedAt,
  };
  return { ok: true, value: response };
}

export function createInMemoryAutomatedReportRepo(): AutomatedReportRepo {
  const store = new Map<string, AutomatedReportRecord>();
  return {
    async findByReportId(reportId: string): Promise<AutomatedReportRecord | null> {
      const found = store.get(reportId);
      return found === undefined ? null : found;
    },
    async insert(record: AutomatedReportRecord): Promise<void> {
      if (store.has(record.reportId)) {
        throw new Error(`duplicate reportId: ${record.reportId}`);
      }
      store.set(record.reportId, record);
    },
  };
}
