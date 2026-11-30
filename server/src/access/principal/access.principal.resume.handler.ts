import { randomUUID } from 'node:crypto';

export type PrincipalStatus = 'active' | 'suspended' | 'revoked';

export interface PrincipalRecord {
  principalId: string;
  tenantId: string;
  status: PrincipalStatus;
  displayName: string;
  updatedAt: string;
  version: number;
}

export interface ResumePrincipalRequest {
  principalId: string;
  tenantId: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface ResumePrincipalResponse {
  principalId: string;
  tenantId: string;
  status: PrincipalStatus;
  resumed: boolean;
  version: number;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PRECONDITION_FAILED'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface PrincipalRepo {
  findById(tenantId: string, principalId: string): Promise<PrincipalRecord | null>;
  updateStatus(
    tenantId: string,
    principalId: string,
    expectedVersion: number,
    status: PrincipalStatus,
  ): Promise<PrincipalRecord | null>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ResumePrincipalResponse | null>;
  put(key: string, value: ResumePrincipalResponse): Promise<void>;
}

export class InMemoryPrincipalRepo implements PrincipalRepo {
  private readonly rows = new Map<string, PrincipalRecord>();

  constructor(seed: PrincipalRecord[] = []) {
    for (const row of seed) {
      this.rows.set(this.key(row.tenantId, row.principalId), { ...row });
    }
  }

  private key(tenantId: string, principalId: string): string {
    return `${tenantId}::${principalId}`;
  }

  async findById(tenantId: string, principalId: string): Promise<PrincipalRecord | null> {
    const row = this.rows.get(this.key(tenantId, principalId));
    return row ? { ...row } : null;
  }

  async updateStatus(
    tenantId: string,
    principalId: string,
    expectedVersion: number,
    status: PrincipalStatus,
  ): Promise<PrincipalRecord | null> {
    const k = this.key(tenantId, principalId);
    const row = this.rows.get(k);
    if (!row) return null;
    if (row.version !== expectedVersion) return null;
    const next: PrincipalRecord = {
      ...row,
      status,
      version: row.version + 1,
      updatedAt: new Date().toISOString(),
    };
    this.rows.set(k, next);
    return { ...next };
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, ResumePrincipalResponse>();

  async get(key: string): Promise<ResumePrincipalResponse | null> {
    const v = this.entries.get(key);
    return v ? { ...v } : null;
  }

  async put(key: string, value: ResumePrincipalResponse): Promise<void> {
    this.entries.set(key, { ...value });
  }
}

export interface ResumePrincipalDeps {
  repo: PrincipalRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
}

const PRINCIPAL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_REASON_LEN = 512;
const MAX_IDEMPOTENCY_KEY_LEN = 128;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function validate(input: unknown): HandlerResult<ResumePrincipalRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.principalId) || !PRINCIPAL_ID_RE.test(raw.principalId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'principalId is invalid', details: { field: 'principalId' } },
    };
  }
  if (!isNonEmptyString(raw.tenantId) || !TENANT_ID_RE.test(raw.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is invalid', details: { field: 'tenantId' } },
    };
  }
  if (raw.reason !== undefined) {
    if (typeof raw.reason !== 'string' || raw.reason.length > MAX_REASON_LEN) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'reason is invalid', details: { field: 'reason' } },
      };
    }
  }
  if (raw.idempotencyKey !== undefined) {
    if (
      typeof raw.idempotencyKey !== 'string' ||
      raw.idempotencyKey.length === 0 ||
      raw.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LEN
    ) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'idempotencyKey is invalid',
          details: { field: 'idempotencyKey' },
        },
      };
    }
  }

  const req: ResumePrincipalRequest = {
    principalId: raw.principalId,
    tenantId: raw.tenantId,
  };
  if (typeof raw.reason === 'string') req.reason = raw.reason;
  if (typeof raw.idempotencyKey === 'string') req.idempotencyKey = raw.idempotencyKey;
  return { ok: true, value: req };
}

function buildIdempotencyKey(req: ResumePrincipalRequest): string {
  if (req.idempotencyKey) {
    return `access.principal.resume:${req.tenantId}:${req.principalId}:${req.idempotencyKey}`;
  }
  return `access.principal.resume:${req.tenantId}:${req.principalId}:auto`;
}

export async function resumePrincipal(
  deps: ResumePrincipalDeps,
  input: unknown,
): Promise<HandlerResult<ResumePrincipalResponse>> {
  const validated = validate(input);
  if (!validated.ok) return validated;
  const req = validated.value;

  const idemKey = buildIdempotencyKey(req);
  try {
    const cached = await deps.idempotency.get(idemKey);
    if (cached) {
      return { ok: true, value: cached };
    }

    const existing = await deps.repo.findById(req.tenantId, req.principalId);
    if (!existing) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'principal not found',
          details: { principalId: req.principalId, tenantId: req.tenantId },
        },
      };
    }

    if (existing.status === 'revoked') {
      return {
        ok: false,
        error: {
          code: 'PRECONDITION_FAILED',
          message: 'revoked principal cannot be resumed',
          details: { principalId: req.principalId, status: existing.status },
        },
      };
    }

    if (existing.status === 'active') {
      const already: ResumePrincipalResponse = {
        principalId: existing.principalId,
        tenantId: existing.tenantId,
        status: existing.status,
        resumed: false,
        version: existing.version,
        updatedAt: existing.updatedAt,
      };
      await deps.idempotency.put(idemKey, already);
      return { ok: true, value: already };
    }

    const updated = await deps.repo.updateStatus(
      req.tenantId,
      req.principalId,
      existing.version,
      'active',
    );
    if (!updated) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'concurrent modification detected',
          details: { principalId: req.principalId, expectedVersion: existing.version },
        },
      };
    }

    const resp: ResumePrincipalResponse = {
      principalId: updated.principalId,
      tenantId: updated.tenantId,
      status: updated.status,
      resumed: true,
      version: updated.version,
      updatedAt: updated.updatedAt,
    };
    await deps.idempotency.put(idemKey, resp);
    return { ok: true, value: resp };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL', message, details: { traceId: randomUUID() } },
    };
  }
}

export function createResumePrincipalHandler(deps: ResumePrincipalDeps) {
  return async function handler(input: unknown): Promise<HandlerResult<ResumePrincipalResponse>> {
    return resumePrincipal(deps, input);
  };
}
