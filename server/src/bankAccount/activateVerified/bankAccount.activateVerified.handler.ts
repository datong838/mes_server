import { randomUUID } from 'node:crypto';

export type BankAccountStatus = 'pending' | 'verified' | 'rejected';

export interface BankAccountRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly accountNo: string;
  readonly status: BankAccountStatus;
  readonly verifiedAt: string | null;
  readonly updatedAt: string;
}

export interface ActivateVerifiedRequest {
  readonly tenantId: string;
  readonly bankAccountId: string;
  readonly idempotencyKey: string;
  readonly operatorId: string;
}

export interface ActivateVerifiedResponse {
  readonly bankAccountId: string;
  readonly status: BankAccountStatus;
  readonly verifiedAt: string;
  readonly idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface ServiceError {
  readonly code: ErrorCode;
  readonly message: string;
}

export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ServiceError };

export interface BankAccountRepo {
  findById(tenantId: string, bankAccountId: string): Promise<BankAccountRecord | null>;
  markVerified(
    tenantId: string,
    bankAccountId: string,
    verifiedAt: string,
  ): Promise<BankAccountRecord>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<ActivateVerifiedResponse | null>;
  put(tenantId: string, key: string, value: ActivateVerifiedResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface Deps {
  readonly bankAccountRepo: BankAccountRepo;
  readonly idempotencyRepo: IdempotencyRepo;
  readonly clock: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const KEY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(input: unknown): Result<ActivateVerifiedRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const { tenantId, bankAccountId, idempotencyKey, operatorId } = raw;

  if (!isNonEmptyString(tenantId) || !ID_PATTERN.test(tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is invalid' } };
  }
  if (!isNonEmptyString(bankAccountId) || !ID_PATTERN.test(bankAccountId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'bankAccountId is invalid' } };
  }
  if (!isNonEmptyString(idempotencyKey) || !KEY_PATTERN.test(idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid' } };
  }
  if (!isNonEmptyString(operatorId) || !ID_PATTERN.test(operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is invalid' } };
  }

  return {
    ok: true,
    value: {
      tenantId: tenantId.trim(),
      bankAccountId: bankAccountId.trim(),
      idempotencyKey: idempotencyKey.trim(),
      operatorId: operatorId.trim(),
    },
  };
}

async function activateVerifiedService(
  deps: Deps,
  req: ActivateVerifiedRequest,
): Promise<Result<ActivateVerifiedResponse>> {
  const replay = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
  if (replay !== null) {
    if (replay.bankAccountId !== req.bankAccountId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for another bank account',
        },
      };
    }
    return { ok: true, value: { ...replay, idempotentReplay: true } };
  }

  const account = await deps.bankAccountRepo.findById(req.tenantId, req.bankAccountId);
  if (account === null) {
    return { ok: false, error: { code: 'NOT_FOUND', message: 'bank account not found' } };
  }
  if (account.status === 'rejected') {
    return {
      ok: false,
      error: { code: 'CONFLICT_STATE', message: 'rejected bank account cannot be activated' },
    };
  }

  const verifiedAt = deps.clock.now().toISOString();
  const updated = await deps.bankAccountRepo.markVerified(
    req.tenantId,
    req.bankAccountId,
    verifiedAt,
  );

  const response: ActivateVerifiedResponse = {
    bankAccountId: updated.id,
    status: updated.status,
    verifiedAt: updated.verifiedAt ?? verifiedAt,
    idempotentReplay: false,
  };

  await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, response);
  return { ok: true, value: response };
}

export interface HandlerResult {
  readonly status: number;
  readonly body: ActivateVerifiedResponse | ServiceError;
}

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  NOT_FOUND: 404,
  CONFLICT_STATE: 409,
  IDEMPOTENCY_CONFLICT: 409,
};

export async function activateVerifiedHandler(
  deps: Deps,
  input: unknown,
): Promise<HandlerResult> {
  const validated = validate(input);
  if (!validated.ok) {
    return { status: STATUS_BY_CODE[validated.error.code], body: validated.error };
  }

  const result = await activateVerifiedService(deps, validated.value);
  if (!result.ok) {
    return { status: STATUS_BY_CODE[result.error.code], body: result.error };
  }
  return { status: 200, body: result.value };
}

export interface InMemoryStoreOptions {
  readonly accounts?: readonly BankAccountRecord[];
}

export function createInMemoryDeps(options: InMemoryStoreOptions = {}): Deps {
  const accounts = new Map<string, BankAccountRecord>();
  for (const account of options.accounts ?? []) {
    accounts.set(`${account.tenantId}:${account.id}`, account);
  }
  const idempotency = new Map<string, ActivateVerifiedResponse>();

  const bankAccountRepo: BankAccountRepo = {
    async findById(tenantId, bankAccountId) {
      return accounts.get(`${tenantId}:${bankAccountId}`) ?? null;
    },
    async markVerified(tenantId, bankAccountId, verifiedAt) {
      const key = `${tenantId}:${bankAccountId}`;
      const existing = accounts.get(key);
      if (existing === undefined) {
        throw new Error(`bank account ${bankAccountId} not found`);
      }
      const updated: BankAccountRecord = {
        ...existing,
        status: 'verified',
        verifiedAt,
        updatedAt: verifiedAt,
      };
      accounts.set(key, updated);
      return updated;
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async get(tenantId, key) {
      return idempotency.get(`${tenantId}:${key}`) ?? null;
    },
    async put(tenantId, key, value) {
      idempotency.set(`${tenantId}:${key}`, value);
    },
  };

  const clock: Clock = {
    now: () => new Date(),
  };

  return { bankAccountRepo, idempotencyRepo, clock };
}

export function newBankAccountId(): string {
  return randomUUID();
}
