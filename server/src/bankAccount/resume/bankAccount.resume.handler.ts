import { randomUUID } from 'node:crypto';

export type BankAccountStatus = 'active' | 'frozen' | 'closed';

export interface BankAccountRecord {
  id: string;
  tenantId: string;
  accountNo: string;
  status: BankAccountStatus;
  updatedAt: string;
}

export interface ResumeBankAccountRequest {
  tenantId: string;
  accountId: string;
  reason?: string;
}

export interface ResumeBankAccountResponse {
  accountId: string;
  status: BankAccountStatus;
  resumedAt: string;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface BankAccountRepo {
  findById(tenantId: string, accountId: string): Promise<BankAccountRecord | null>;
  updateStatus(
    tenantId: string,
    accountId: string,
    status: BankAccountStatus,
    updatedAt: string,
  ): Promise<BankAccountRecord | null>;
}

export interface ResumeDeps {
  repo: BankAccountRepo;
  now?: () => Date;
  newId?: () => string;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  if (v == null || typeof v !== 'object') return false;
  const candidate = v as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ResumeBankAccountRequest> {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as { tenantId?: unknown; accountId?: unknown; reason?: unknown };
  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' } };
  }
  if (!isNonEmptyString(raw.accountId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'accountId is required' } };
  }
  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'reason must be a string' } };
  }
  const req: ResumeBankAccountRequest = {
    tenantId: raw.tenantId.trim(),
    accountId: raw.accountId.trim(),
  };
  if (typeof raw.reason === 'string' && raw.reason.trim().length > 0) {
    req.reason = raw.reason.trim();
  }
  return { ok: true, data: req };
}

export async function resumeBankAccount(
  input: unknown,
  deps: ResumeDeps,
): Promise<HandlerResult<ResumeBankAccountResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) return validated;
  const req = validated.data;

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  try {
    const existing = await deps.repo.findById(req.tenantId, req.accountId);
    if (existing == null) {
      return { ok: false, error: { code: 'NOT_FOUND', message: 'bank account not found' } };
    }
    if (existing.status === 'closed') {
      return { ok: false, error: { code: 'CONFLICT', message: 'closed account cannot be resumed' } };
    }
    if (existing.status === 'active') {
      return {
        ok: true,
        data: { accountId: existing.id, status: 'active', resumedAt: existing.updatedAt },
      };
    }

    const resumedAt = now().toISOString();
    const updated = await deps.repo.updateStatus(
      req.tenantId,
      req.accountId,
      'active',
      resumedAt,
    );
    if (updated == null) {
      return { ok: false, error: { code: 'NOT_FOUND', message: 'bank account not found' } };
    }
    void newId;
    return {
      ok: true,
      data: { accountId: updated.id, status: updated.status, resumedAt: updated.updatedAt },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

export function createInMemoryBankAccountRepo(
  seed: readonly BankAccountRecord[] = [],
): BankAccountRepo {
  const store = new Map<string, BankAccountRecord>();
  for (const rec of seed) {
    store.set(`${rec.tenantId}::${rec.id}`, { ...rec });
  }
  return {
    async findById(tenantId: string, accountId: string): Promise<BankAccountRecord | null> {
      const found = store.get(`${tenantId}::${accountId}`);
      return found ? { ...found } : null;
    },
    async updateStatus(
      tenantId: string,
      accountId: string,
      status: BankAccountStatus,
      updatedAt: string,
    ): Promise<BankAccountRecord | null> {
      const key = `${tenantId}::${accountId}`;
      const found = store.get(key);
      if (!found) return null;
      const next: BankAccountRecord = { ...found, status, updatedAt };
      store.set(key, next);
      return { ...next };
    },
  };
}
