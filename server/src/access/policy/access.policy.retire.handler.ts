import { createHash } from 'node:crypto';

export type ResultKind = 'retired' | 'already_retired';

export interface RetirePolicyRequest {
  policyId: string;
  reason?: string;
  operatorId: string;
  idempotencyKey?: string;
}

export interface RetirePolicyResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  policyId: string;
  retiredAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'POLICY_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ErrorResponse {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface SuccessResponse {
  ok: true;
  data: RetirePolicyResponse;
}

export type RetirePolicyResult = SuccessResponse | ErrorResponse;

export interface PolicyRecord {
  policyId: string;
  status: 'draft' | 'active' | 'retired';
  retiredAt: string | null;
  version: number;
}

export interface PolicyRepo {
  findById(policyId: string): Promise<PolicyRecord | null>;
  markRetired(policyId: string, retiredAt: string, reason: string | null): Promise<PolicyRecord>;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  requestHash: string;
  response: RetirePolicyResponse;
}

export interface ReceiptRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | null>;
  save(record: ReceiptRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  policyRepo: PolicyRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
}

const POLICY_ID_PATTERN = /^[A-Za-z0-9_-]{3,64}$/;
const OPERATOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;
const MAX_REASON_LENGTH = 512;

function fail(code: ErrorCode, message: string): ErrorResponse {
  return { ok: false, code, message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hashRequest(req: RetirePolicyRequest): string {
  const canonical = JSON.stringify({
    policyId: req.policyId,
    reason: req.reason ?? null,
    operatorId: req.operatorId,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function buildReceiptId(policyId: string, idempotencyKey: string): string {
  const digest = createHash('sha256')
    .update(`${policyId}:${idempotencyKey}`)
    .digest('hex')
    .slice(0, 24);
  return `rcpt_${digest}`;
}

interface ValidatedInput {
  policyId: string;
  reason: string | null;
  operatorId: string;
  idempotencyKey: string;
}

function validate(raw: unknown): { ok: true; value: ValidatedInput } | { ok: false; error: ErrorResponse } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'request body must be an object') };
  }

  const policyId = raw['policyId'];
  if (typeof policyId !== 'string' || !POLICY_ID_PATTERN.test(policyId)) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'policyId is required and must match ^[A-Za-z0-9_-]{3,64}$') };
  }

  const operatorId = raw['operatorId'];
  if (typeof operatorId !== 'string' || !OPERATOR_ID_PATTERN.test(operatorId)) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'operatorId is required and must match ^[A-Za-z0-9_-]{1,64}$') };
  }

  const rawReason = raw['reason'];
  let reason: string | null = null;
  if (rawReason !== undefined && rawReason !== null) {
    if (typeof rawReason !== 'string') {
      return { ok: false, error: fail('INVALID_ARGUMENT', 'reason must be a string when provided') };
    }
    if (rawReason.length > MAX_REASON_LENGTH) {
      return { ok: false, error: fail('INVALID_ARGUMENT', `reason must be at most ${MAX_REASON_LENGTH} characters`) };
    }
    const trimmed = rawReason.trim();
    reason = trimmed.length > 0 ? trimmed : null;
  }

  const rawKey = raw['idempotencyKey'];
  let idempotencyKey: string;
  if (rawKey === undefined || rawKey === null) {
    idempotencyKey = `auto:${hashRequest({ policyId, operatorId, reason: reason ?? undefined })}`;
  } else if (typeof rawKey === 'string' && IDEMPOTENCY_KEY_PATTERN.test(rawKey)) {
    idempotencyKey = rawKey;
  } else {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'idempotencyKey must match ^[A-Za-z0-9:_-]{8,128}$') };
  }

  return { ok: true, value: { policyId, reason, operatorId, idempotencyKey } };
}

export function createRetirePolicyHandler(deps: HandlerDeps) {
  return async function handler(raw: unknown): Promise<RetirePolicyResult> {
    const validated = validate(raw);
    if (!validated.ok) {
      return validated.error;
    }
    const input = validated.value;
    const requestHash = hashRequest({
      policyId: input.policyId,
      operatorId: input.operatorId,
      reason: input.reason ?? undefined,
    });

    try {
      const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(input.idempotencyKey);
      if (existingReceipt !== null) {
        if (existingReceipt.requestHash !== requestHash) {
          return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey was already used with a different payload');
        }
        return { ok: true, data: existingReceipt.response };
      }

      const policy = await deps.policyRepo.findById(input.policyId);
      if (policy === null) {
        return fail('POLICY_NOT_FOUND', `policy ${input.policyId} not found`);
      }

      let resultKind: ResultKind;
      let retiredAt: string;
      if (policy.status === 'retired') {
        resultKind = 'already_retired';
        retiredAt = policy.retiredAt ?? deps.clock.now().toISOString();
      } else {
        resultKind = 'retired';
        const nowIso = deps.clock.now().toISOString();
        const updated = await deps.policyRepo.markRetired(input.policyId, nowIso, input.reason);
        retiredAt = updated.retiredAt ?? nowIso;
      }

      const response: RetirePolicyResponse = {
        receiptId: buildReceiptId(input.policyId, input.idempotencyKey),
        idempotencyKey: input.idempotencyKey,
        resultKind,
        policyId: input.policyId,
        retiredAt,
      };

      await deps.receiptRepo.save({
        receiptId: response.receiptId,
        idempotencyKey: input.idempotencyKey,
        requestHash,
        response,
      });

      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export const handler = createRetirePolicyHandler;
