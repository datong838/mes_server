import { createHash } from 'node:crypto';

export interface VerifyClaimRequest {
  tenantId: string;
  customerId: string;
  claimId: string;
  claimToken: string;
  requestedAt?: string;
}

export interface VerifyClaimResponse {
  claimId: string;
  customerId: string;
  verified: boolean;
  status: 'VERIFIED' | 'REJECTED' | 'ALREADY_VERIFIED';
  verifiedAt: string;
  idempotencyKey: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CLAIM_MISMATCH'
  | 'CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; data: VerifyClaimResponse }
  | { ok: false; error: HandlerError };

export interface ClaimRecord {
  claimId: string;
  tenantId: string;
  customerId: string;
  claimTokenHash: string;
  status: 'PENDING' | 'VERIFIED' | 'REJECTED';
  verifiedAt: string | null;
}

export interface ClaimRepo {
  findClaim(tenantId: string, claimId: string): Promise<ClaimRecord | null>;
  markVerified(
    tenantId: string,
    claimId: string,
    verifiedAt: string,
  ): Promise<ClaimRecord>;
}

export interface IdempotencyStore {
  get(key: string): Promise<VerifyClaimResponse | null>;
  put(key: string, value: VerifyClaimResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface VerifyClaimDeps {
  repo: ClaimRepo;
  idempotency: IdempotencyStore;
  clock: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9._-]{8,256}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function buildIdempotencyKey(req: VerifyClaimRequest): string {
  return createHash('sha256')
    .update(`${req.tenantId}|${req.customerId}|${req.claimId}|${req.claimToken}`, 'utf8')
    .digest('hex');
}

export function validateRequest(input: unknown): HandlerResult | VerifyClaimRequest {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  if (!isNonEmptyString(raw.tenantId)) missing.push('tenantId');
  if (!isNonEmptyString(raw.customerId)) missing.push('customerId');
  if (!isNonEmptyString(raw.claimId)) missing.push('claimId');
  if (!isNonEmptyString(raw.claimToken)) missing.push('claimToken');
  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `missing or empty fields: ${missing.join(', ')}`,
        details: { missing },
      },
    };
  }
  const tenantId = raw.tenantId as string;
  const customerId = raw.customerId as string;
  const claimId = raw.claimId as string;
  const claimToken = raw.claimToken as string;
  if (!ID_PATTERN.test(tenantId) || !ID_PATTERN.test(customerId) || !ID_PATTERN.test(claimId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'tenantId/customerId/claimId must match ^[A-Za-z0-9_-]{1,64}$',
      },
    };
  }
  if (!TOKEN_PATTERN.test(claimToken)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'claimToken must match ^[A-Za-z0-9._-]{8,256}$',
      },
    };
  }
  if (raw.requestedAt !== undefined && !isNonEmptyString(raw.requestedAt)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'requestedAt must be a non-empty string' },
    };
  }
  return { tenantId, customerId, claimId, claimToken, requestedAt: raw.requestedAt as string | undefined };
}

export async function verifyClaim(
  input: unknown,
  deps: VerifyClaimDeps,
): Promise<HandlerResult> {
  const validated = validateRequest(input);
  if ('ok' in validated) {
    return validated;
  }
  const req = validated;
  const idempotencyKey = buildIdempotencyKey(req);

  const cached = await deps.idempotency.get(idempotencyKey);
  if (cached !== null) {
    return { ok: true, data: cached };
  }

  const claim = await deps.repo.findClaim(req.tenantId, req.claimId);
  if (claim === null) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `claim ${req.claimId} not found for tenant ${req.tenantId}`,
      },
    };
  }
  if (claim.customerId !== req.customerId) {
    return {
      ok: false,
      error: {
        code: 'CLAIM_MISMATCH',
        message: 'claim does not belong to the given customer',
      },
    };
  }
  if (claim.claimTokenHash !== hashToken(req.claimToken)) {
    return {
      ok: false,
      error: { code: 'CLAIM_MISMATCH', message: 'claim token does not match' },
    };
  }

  if (claim.status === 'VERIFIED') {
    const already: VerifyClaimResponse = {
      claimId: claim.claimId,
      customerId: claim.customerId,
      verified: true,
      status: 'ALREADY_VERIFIED',
      verifiedAt: claim.verifiedAt ?? deps.clock.now().toISOString(),
      idempotencyKey,
    };
    await deps.idempotency.put(idempotencyKey, already);
    return { ok: true, data: already };
  }

  if (claim.status === 'REJECTED') {
    return {
      ok: false,
      error: { code: 'CONFLICT', message: 'claim has been rejected and cannot be verified' },
    };
  }

  const verifiedAt = deps.clock.now().toISOString();
  const updated = await deps.repo.markVerified(req.tenantId, req.claimId, verifiedAt);
  const response: VerifyClaimResponse = {
    claimId: updated.claimId,
    customerId: updated.customerId,
    verified: true,
    status: 'VERIFIED',
    verifiedAt: updated.verifiedAt ?? verifiedAt,
    idempotencyKey,
  };
  await deps.idempotency.put(idempotencyKey, response);
  return { ok: true, data: response };
}

export class InMemoryClaimRepo implements ClaimRepo {
  private readonly claims = new Map<string, ClaimRecord>();

  constructor(seed: ClaimRecord[] = []) {
    for (const c of seed) {
      this.claims.set(`${c.tenantId}:${c.claimId}`, { ...c });
    }
  }

  async findClaim(tenantId: string, claimId: string): Promise<ClaimRecord | null> {
    const found = this.claims.get(`${tenantId}:${claimId}`);
    return found ? { ...found } : null;
  }

  async markVerified(
    tenantId: string,
    claimId: string,
    verifiedAt: string,
  ): Promise<ClaimRecord> {
    const key = `${tenantId}:${claimId}`;
    const found = this.claims.get(key);
    if (!found) {
      throw new Error(`claim ${claimId} not found`);
    }
    const updated: ClaimRecord = { ...found, status: 'VERIFIED', verifiedAt };
    this.claims.set(key, updated);
    return { ...updated };
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly store = new Map<string, VerifyClaimResponse>();

  async get(key: string): Promise<VerifyClaimResponse | null> {
    const found = this.store.get(key);
    return found ? { ...found } : null;
  }

  async put(key: string, value: VerifyClaimResponse): Promise<void> {
    this.store.set(key, { ...value });
  }
}

export class FixedClock implements Clock {
  constructor(private readonly fixed: Date) {}

  now(): Date {
    return new Date(this.fixed.getTime());
  }
}
