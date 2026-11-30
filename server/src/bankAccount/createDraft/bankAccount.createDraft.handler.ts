import { randomUUID } from 'node:crypto';

export type BankAccountStatus = 'DRAFT';

export interface BankAccountDraft {
  id: string;
  tenantId: string;
  accountNo: string;
  accountName: string;
  bankName: string;
  currency: string;
  status: BankAccountStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDraftInput {
  tenantId: string;
  accountNo: string;
  accountName: string;
  bankName: string;
  currency: string;
  requestId?: string;
}

export interface CreateDraftResult {
  code: 'OK' | 'IDEMPOTENT_REPLAY';
  data: BankAccountDraft;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'DUPLICATE_ACCOUNT'
  | 'INTERNAL_ERROR';

export class BankAccountError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'BankAccountError';
    this.code = code;
    this.details = details;
  }
}

export interface BankAccountRepo {
  findByIdempotencyKey(tenantId: string, requestId: string): Promise<BankAccountDraft | null>;
  findByAccountNo(tenantId: string, accountNo: string): Promise<BankAccountDraft | null>;
  insertDraft(
    draft: BankAccountDraft,
    idempotencyKey: string | null,
  ): Promise<BankAccountDraft>;
}

export class InMemoryBankAccountRepo implements BankAccountRepo {
  private readonly byId = new Map<string, BankAccountDraft>();
  private readonly byIdempotency = new Map<string, string>();

  private idemKey(tenantId: string, requestId: string): string {
    return `${tenantId}::${requestId}`;
  }

  async findByIdempotencyKey(
    tenantId: string,
    requestId: string,
  ): Promise<BankAccountDraft | null> {
    const id = this.byIdempotency.get(this.idemKey(tenantId, requestId));
    if (!id) return null;
    return this.byId.get(id) ?? null;
  }

  async findByAccountNo(tenantId: string, accountNo: string): Promise<BankAccountDraft | null> {
    for (const draft of this.byId.values()) {
      if (draft.tenantId === tenantId && draft.accountNo === accountNo) return draft;
    }
    return null;
  }

  async insertDraft(
    draft: BankAccountDraft,
    idempotencyKey: string | null,
  ): Promise<BankAccountDraft> {
    this.byId.set(draft.id, draft);
    if (idempotencyKey) {
      this.byIdempotency.set(this.idemKey(draft.tenantId, idempotencyKey), draft.id);
    }
    return draft;
  }
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const ACCOUNT_NO_RE = /^[0-9A-Za-z-]{4,64}$/;

function requireString(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== 'string') {
    throw new BankAccountError('MISSING_FIELD', `field '${field}' must be a string`, { field });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new BankAccountError('MISSING_FIELD', `field '${field}' is required`, { field });
  }
  if (trimmed.length > maxLen) {
    throw new BankAccountError('INVALID_ARGUMENT', `field '${field}' exceeds ${maxLen} chars`, {
      field,
      maxLen,
    });
  }
  return trimmed;
}

export function validateCreateDraftInput(raw: unknown): CreateDraftInput {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BankAccountError('INVALID_ARGUMENT', 'payload must be an object');
  }
  const obj = raw as Record<string, unknown>;

  const tenantId = requireString(obj.tenantId, 'tenantId', 64);
  const accountNo = requireString(obj.accountNo, 'accountNo', 64);
  const accountName = requireString(obj.accountName, 'accountName', 128);
  const bankName = requireString(obj.bankName, 'bankName', 128);
  const currency = requireString(obj.currency, 'currency', 3).toUpperCase();

  if (!ACCOUNT_NO_RE.test(accountNo)) {
    throw new BankAccountError('INVALID_ARGUMENT', 'accountNo format invalid', {
      field: 'accountNo',
    });
  }
  if (!CURRENCY_RE.test(currency)) {
    throw new BankAccountError('INVALID_ARGUMENT', 'currency must be ISO-4217 alpha-3', {
      field: 'currency',
    });
  }

  let requestId: string | undefined;
  if (obj.requestId !== undefined && obj.requestId !== null) {
    requestId = requireString(obj.requestId, 'requestId', 128);
  }

  return { tenantId, accountNo, accountName, bankName, currency, requestId };
}

export class BankAccountCreateDraftService {
  constructor(
    private readonly repo: BankAccountRepo,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => randomUUID(),
  ) {}

  async createDraft(raw: unknown): Promise<CreateDraftResult> {
    const input = validateCreateDraftInput(raw);

    if (input.requestId) {
      const existing = await this.repo.findByIdempotencyKey(input.tenantId, input.requestId);
      if (existing) {
        return { code: 'IDEMPOTENT_REPLAY', data: existing };
      }
    }

    const duplicate = await this.repo.findByAccountNo(input.tenantId, input.accountNo);
    if (duplicate) {
      throw new BankAccountError('DUPLICATE_ACCOUNT', 'bank account already exists', {
        tenantId: input.tenantId,
        accountNo: input.accountNo,
      });
    }

    const ts = this.now().toISOString();
    const draft: BankAccountDraft = {
      id: this.newId(),
      tenantId: input.tenantId,
      accountNo: input.accountNo,
      accountName: input.accountName,
      bankName: input.bankName,
      currency: input.currency,
      status: 'DRAFT',
      createdAt: ts,
      updatedAt: ts,
    };

    const saved = await this.repo.insertDraft(draft, input.requestId ?? null);
    return { code: 'OK', data: saved };
  }
}

export interface HandlerResponse {
  status: number;
  body: Record<string, unknown>;
}

export function createBankAccountCreateDraftHandler(
  service: BankAccountCreateDraftService,
): (payload: unknown) => Promise<HandlerResponse> {
  return async (payload: unknown): Promise<HandlerResponse> => {
    try {
      const result = await service.createDraft(payload);
      return {
        status: result.code === 'OK' ? 201 : 200,
        body: { code: result.code, data: result.data },
      };
    } catch (err) {
      if (err instanceof BankAccountError) {
        const status =
          err.code === 'DUPLICATE_ACCOUNT'
            ? 409
            : err.code === 'INTERNAL_ERROR'
              ? 500
              : 400;
        return {
          status,
          body: { code: err.code, message: err.message, details: err.details ?? {} },
        };
      }
      return {
        status: 500,
        body: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'unknown error',
        },
      };
    }
  };
}
