import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * importNormalizationCapture.get
 *
 * Read path for a single import-normalization capture record.
 * Key principle (highest priority): every read MUST be anchored by
 * tenant + partition key (captureDate) — no cross-tenant scans, no bare
 * UUID lookups against the partitioned table.
 */

export interface GetCaptureRequest {
  tenantId: string;
  captureId: string;
  /** Business date anchor — required to hit the target partition. */
  captureDate: string;
}

export interface CaptureRecord {
  tenantId: string;
  captureId: string;
  captureDate: string;
  sourceSystem: string;
  status: string;
  normalizedCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface GetCaptureResponse {
  ok: true;
  data: CaptureRecord;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface ErrorResponse {
  ok: false;
  code: ErrorCode;
  message: string;
}

export type HandlerResult = GetCaptureResponse | ErrorResponse;

/** Data-access layer (repo) contract — implemented against frozen DDL. */
export interface CaptureRepo {
  findOne(anchor: {
    tenantId: string;
    captureId: string;
    captureDate: string;
  }): Promise<CaptureRecord | null>;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isValidDate(v: string): boolean {
  if (!DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * Input validation. Enforces tenant + partition-key anchoring before any
 * repo access happens.
 */
export function validateRequest(
  input: unknown,
): { ok: true; value: GetCaptureRequest } | ErrorResponse {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(raw.captureId) || !UUID_RE.test(raw.captureId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'captureId must be a UUID' };
  }
  if (!isNonEmptyString(raw.captureDate) || !isValidDate(raw.captureDate)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'captureDate must be a valid YYYY-MM-DD business date anchor',
    };
  }

  return {
    ok: true,
    value: {
      tenantId: raw.tenantId.trim(),
      captureId: raw.captureId.trim(),
      captureDate: raw.captureDate.trim(),
    },
  };
}

/** Service layer: orchestrates validation + repo lookup. */
export async function getCapture(
  repo: CaptureRepo,
  input: unknown,
): Promise<HandlerResult> {
  const validated = validateRequest(input);
  if (!validated.ok) return validated;

  try {
    const record = await repo.findOne(validated.value);
    if (!record) {
      return { ok: false, code: 'NOT_FOUND', message: 'capture not found' };
    }
    return { ok: true, data: record };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return { ok: false, code: 'INTERNAL_ERROR', message };
  }
}

function statusFor(code: ErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return 400;
    case 'NOT_FOUND':
      return 404;
    default:
      return 500;
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text.length === 0) return undefined;
  return JSON.parse(text) as unknown;
}

/** HTTP handler: parse + validate + orchestrate. */
export function createHandler(repo: CaptureRepo) {
  return async function handler(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch {
      const err: ErrorResponse = {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: 'malformed JSON body',
      };
      res.statusCode = 400;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(err));
      return;
    }

    const result = await getCapture(repo, body);
    res.statusCode = result.ok ? 200 : statusFor(result.code);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(result));
  };
}
