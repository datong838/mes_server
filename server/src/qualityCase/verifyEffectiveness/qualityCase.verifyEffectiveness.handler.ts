import { createHash } from 'node:crypto';

export type QualityCaseId = string;

export interface VerifyEffectivenessRequest {
  caseId: QualityCaseId;
  operatorId: string;
  effectivenessScore: number;
  verifiedAt?: string;
  remark?: string;
  idempotencyKey?: string;
}

export interface VerifyEffectivenessResponse {
  caseId: QualityCaseId;
  status: 'VERIFIED_EFFECTIVE' | 'VERIFIED_INEFFECTIVE';
  effectivenessScore: number;
  verifiedAt: string;
  operatorId: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CASE_NOT_FOUND'
  | 'CASE_STATE_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface QualityCaseRecord {
  caseId: QualityCaseId;
  status: 'OPEN' | 'CLOSED' | 'VERIFIED';
  effectivenessScore: number | null;
  verifiedAt: string | null;
  operatorId: string | null;
}

export interface QualityCaseRepo {
  findById(caseId: QualityCaseId): Promise<QualityCaseRecord | null>;
  saveVerification(record: QualityCaseRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<VerifyEffectivenessResponse | null>;
  put(key: string, value: VerifyEffectivenessResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: QualityCaseRepo;
  idempotency: IdempotencyStore;
  clock: Clock;
}

const MIN_SCORE = 0;
const MAX_SCORE = 100;
const MAX_REMARK_LEN = 500;
const MAX_ID_LEN = 128;

function isNonEmptyString(v: unknown, maxLen: number): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= maxLen;
}

function isValidIsoDate(v: string): boolean {
  const t = Date.parse(v);
  return Number.isFinite(t);
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code, message, ...(details ? { details } : {}) } };
}

function deriveIdempotencyKey(req: VerifyEffectivenessRequest): string {
  if (req.idempotencyKey && req.idempotencyKey.trim().length > 0) {
    return `explicit:${req.idempotencyKey.trim()}`;
  }
  const raw = [req.caseId, req.operatorId, String(req.effectivenessScore), req.verifiedAt ?? ''].join('|');
  return `derived:${createHash('sha256').update(raw).digest('hex')}`;
}

function validate(req: unknown): HandlerResult<VerifyEffectivenessRequest> {
  if (typeof req !== 'object' || req === null) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const r = req as Record<string, unknown>;

  if (!isNonEmptyString(r.caseId, MAX_ID_LEN)) {
    return fail('INVALID_ARGUMENT', 'caseId is required and must be a non-empty string', { field: 'caseId' });
  }
  if (!isNonEmptyString(r.operatorId, MAX_ID_LEN)) {
    return fail('INVALID_ARGUMENT', 'operatorId is required and must be a non-empty string', { field: 'operatorId' });
  }
  if (typeof r.effectivenessScore !== 'number' || !Number.isFinite(r.effectivenessScore)) {
    return fail('INVALID_ARGUMENT', 'effectivenessScore must be a finite number', { field: 'effectivenessScore' });
  }
  if (r.effectivenessScore < MIN_SCORE || r.effectivenessScore > MAX_SCORE) {
    return fail('INVALID_ARGUMENT', `effectivenessScore must be within [${MIN_SCORE}, ${MAX_SCORE}]`, {
      field: 'effectivenessScore',
    });
  }
  if (r.verifiedAt !== undefined) {
    if (typeof r.verifiedAt !== 'string' || !isValidIsoDate(r.verifiedAt)) {
      return fail('INVALID_ARGUMENT', 'verifiedAt must be a valid ISO date string', { field: 'verifiedAt' });
    }
  }
  if (r.remark !== undefined) {
    if (typeof r.remark !== 'string' || r.remark.length > MAX_REMARK_LEN) {
      return fail('INVALID_ARGUMENT', `remark must be a string of at most ${MAX_REMARK_LEN} chars`, {
        field: 'remark',
      });
    }
  }
  if (r.idempotencyKey !== undefined) {
    if (!isNonEmptyString(r.idempotencyKey, MAX_ID_LEN)) {
      return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string when provided', {
        field: 'idempotencyKey',
      });
    }
  }

  const out: VerifyEffectivenessRequest = {
    caseId: r.caseId,
    operatorId: r.operatorId,
    effectivenessScore: r.effectivenessScore,
  };
  if (typeof r.verifiedAt === 'string') out.verifiedAt = r.verifiedAt;
  if (typeof r.remark === 'string') out.remark = r.remark;
  if (typeof r.idempotencyKey === 'string') out.idempotencyKey = r.idempotencyKey;
  return { ok: true, value: out };
}

export class VerifyEffectivenessService {
  constructor(private readonly deps: HandlerDeps) {}

  async execute(req: VerifyEffectivenessRequest): Promise<HandlerResult<VerifyEffectivenessResponse>> {
    const idemKey = deriveIdempotencyKey(req);

    const cached = await this.deps.idempotency.get(idemKey);
    if (cached) {
      return { ok: true, value: { ...cached, idempotentReplay: true } };
    }

    const record = await this.deps.repo.findById(req.caseId);
    if (!record) {
      return fail('CASE_NOT_FOUND', `quality case not found: ${req.caseId}`, { caseId: req.caseId });
    }
    if (record.status === 'VERIFIED') {
      return fail('CASE_STATE_CONFLICT', 'quality case already verified', {
        caseId: req.caseId,
        status: record.status,
      });
    }

    const verifiedAt = req.verifiedAt ?? this.deps.clock.now().toISOString();
    const status: VerifyEffectivenessResponse['status'] =
      req.effectivenessScore >= 60 ? 'VERIFIED_EFFECTIVE' : 'VERIFIED_INEFFECTIVE';

    const updated: QualityCaseRecord = {
      ...record,
      status: 'VERIFIED',
      effectivenessScore: req.effectivenessScore,
      verifiedAt,
      operatorId: req.operatorId,
    };
    await this.deps.repo.saveVerification(updated);

    const response: VerifyEffectivenessResponse = {
      caseId: req.caseId,
      status,
      effectivenessScore: req.effectivenessScore,
      verifiedAt,
      operatorId: req.operatorId,
      idempotentReplay: false,
    };
    await this.deps.idempotency.put(idemKey, response);
    return { ok: true, value: response };
  }
}

export async function qualityCaseVerifyEffectivenessHandler(
  rawRequest: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<VerifyEffectivenessResponse>> {
  const validated = validate(rawRequest);
  if (!validated.ok) {
    return validated;
  }
  try {
    const service = new VerifyEffectivenessService(deps);
    return await service.execute(validated.value);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL_ERROR', message);
  }
}

export const handler = qualityCaseVerifyEffectivenessHandler;
export default qualityCaseVerifyEffectivenessHandler;
