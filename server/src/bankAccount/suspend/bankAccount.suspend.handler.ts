import { randomUUID } from 'node:crypto';

export type BankAccountStatus = 'ACTIVE' | 'SUSPENDED' | 'CLOSED';

export interface BankAccountRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly accountNo: string;
  readonly status: BankAccountStatus;
  readonly version: number;
  readonly suspendedAt: string | null;
  readonly suspendReason: string | null;
}

export interface SuspendRequest {
  readonly tenantId: string;
  readonly accountId: string;
  readonly reason: string;
  readonly idempotencyKey: string;
  readonly expectedVersion?: number;
}

export interface SuspendResponse {
  readonly accountId: string;
  readonly status: BankAccountStatus;
  readonly version: number;
  readonly suspendedAt: string;
  readonly idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

export interface BankAccountRepo {
  findById(tenantId: string, accountId: string): Promise<BankAccountRecord | null>;
  updateStatus(
    tenantId: string,
    accountId: string,
    expectedVersion: number,
    patch: { status: BankAccountStatus; suspendedAt: string; suspendReason: string },
  ): Promise<BankAccountRecord | null>;
}

export interface IdempotencyRecord {
  readonly key: string;
  readonly tenantId: string;
  readonly requestHash: string;
  readonly response: SuspendResponse;
}

export interface IdempotencyStore {
  get(tenantId: string, key: string): Promise<IdempotencyRecord | null>;
  put(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface SuspendDeps {
  readonly repo: BankAccountRepo;
  readonly idempotency: IdempotencyStore;
  readonly clock?: Clock;
}

const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const MAX_REASON_LEN = 512;

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return details === undefined ? { ok: false, error: { code, message } } : { ok: false, error: { code, message, details } };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function hashRequest(req: SuspendRequest): string {
  return [req.tenantId, req.accountId, req.reason.trim(), req.expectedVersion ?? 'none'].join('|');
}

export function validateSuspendRequest(input: unknown): HandlerResult<SuspendRequest> {
  if (typeof input !== 'object' || input === null) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw['tenantId']) || !TENANT_ID_RE.test(raw['tenantId'])) {
    return fail('INVALID_ARGUMENT', 'tenantId is required and must match [A-Za-z0-9_-]{1,64}');
  }
  if (!isNonEmptyString(raw['accountId']) || !ACCOUNT_ID_RE.test(raw['accountId'])) {
    return fail('INVALID_ARGUMENT', 'accountId is required and must match [A-Za-z0-9_-]{1,64}');
  }
  if (!isNonEmptyString(raw['reason'])) {
    return fail('INVALID_ARGUMENT', 'reason is required');
  }
  const reason = raw['reason'].trim();
  if (reason.length > MAX_REASON_LEN) {
    return fail('INVALID_ARGUMENT', `reason must be at most ${MAX_REASON_LEN} characters`);
  }
  if (!isNonEmptyString(raw['idempotencyKey']) || !IDEMPOTENCY_KEY_RE.test(raw['idempotencyKey'])) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required and must match [A-Za-z0-9:_-]{8,128}');
  }

  let expectedVersion: number | undefined;
  if (raw['expectedVersion'] !== undefined && raw['expectedVersion'] !== null) {
    const ev = raw['expectedVersion'];
    if (typeof ev !== 'number' || !Number.isInteger(ev) || ev < 0) {
      return fail('INVALID_ARGUMENT', 'expectedVersion must be a non-negative integer');
    }
    expectedVersion = ev;
  }

  const base: SuspendRequest = {
    tenantId: raw['tenantId'],
    accountId: raw['accountId'],
    reason,
    idempotencyKey: raw['idempotencyKey'],
  };
  return { ok: true, value: expectedVersion === undefined ? base : { ...base, expectedVersion } };
}

export class BankAccountSuspendService {
  private readonly repo: BankAccountRepo;
  private readonly idempotency: IdempotencyStore;
  private readonly clock: Clock;

  constructor(deps: SuspendDeps) {
    this.repo = deps.repo;
    this.idempotency = deps.idempotency;
    this.clock = deps.clock ?? { now: () => new Date() };
  }

  async suspend(req: SuspendRequest): Promise<HandlerResult<SuspendResponse>> {
    const requestHash = hashRequest(req);

    const existing = await this.idempotency.get(req.tenantId, req.idempotencyKey);
    if (existing !== null) {
      if (existing.requestHash !== requestHash) {
        return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey reused with a different request payload', {
          idempotencyKey: req.idempotencyKey,
        });
      }
      return { ok: true, value: { ...existing.response, idempotentReplay: true } };
    }

    const account = await this.repo.findById(req.tenantId, req.accountId);
    if (account === null) {
      return fail('NOT_FOUND', 'bank account not found', { accountId: req.accountId });
    }
    if (account.status === 'CLOSED') {
      return fail('CONFLICT_STATE', 'closed bank account cannot be suspended', {
        accountId: account.id,
        status: account.status,
      });
    }
    if (req.expectedVersion !== undefined && req.expectedVersion !== account.version) {
      return fail('VERSION_CONFLICT', 'expectedVersion does not match current version', {
        expectedVersion: req.expectedVersion,
        currentVersion: account.version,
      });
    }

    if (account.status === 'SUSPENDED') {
      const replay: SuspendResponse = {
        accountId: account.id,
        status: account.status,
        version: account.version,
        suspendedAt: account.suspendedAt ?? this.clock.now().toISOString(),
        idempotentReplay: true,
      };
      await this.idempotency.put({
        key: req.idempotencyKey,
        tenantId: req.tenantId,
        requestHash,
        response: replay,
      });
      return { ok: true, value: replay };
    }

    const suspendedAt = this.clock.now().toISOString();
    const updated = await this.repo.updateStatus(req.tenantId, req.accountId, account.version, {
      status: 'SUSPENDED',
      suspendedAt,
      suspendReason: req.reason,
    });
    if (updated === null) {
      return fail('VERSION_CONFLICT', 'concurrent modification detected while suspending account', {
        accountId: req.accountId,
        expectedVersion: account.version,
      });
    }

    const response: SuspendResponse = {
      accountId: updated.id,
      status: updated.status,
      version: updated.version,
      suspendedAt: updated.suspendedAt ?? suspendedAt,
      idempotentReplay: false,
    };
    await this.idempotency.put({
      key: req.idempotencyKey,
      tenantId: req.tenantId,
      requestHash,
      response,
    });
    return { ok: true, value: response };
  }
}

export interface SuspendHandler {
  handle(input: unknown): Promise<HandlerResult<SuspendResponse>>;
}

export function createSuspendHandler(deps: SuspendDeps): SuspendHandler {
  const service = new BankAccountSuspendService(deps);
  return {
    async handle(input: unknown): Promise<HandlerResult<SuspendResponse>> {
      const validated = validateSuspendRequest(input);
      if (!validated.ok) {
        return validated;
      }
      try {
        return await service.suspend(validated.value);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'unexpected error';
        return fail('INTERNAL', 'failed to suspend bank account', { cause: message });
      }
    },
  };
}

export function newTraceId(): string {
  return randomUUID();
}
