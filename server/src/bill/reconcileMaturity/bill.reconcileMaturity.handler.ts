import { randomUUID } from 'node:crypto';

export type BillStatus = 'OPEN' | 'MATURED' | 'RECONCILED' | 'CANCELLED';

export interface BillRecord {
  billId: string;
  tenantId: string;
  billNo: string;
  currency: string;
  faceAmount: number;
  maturityDate: string;
  status: BillStatus;
  reconciledAt: string | null;
  version: number;
}

export interface ReconcileMaturityRequest {
  tenantId: string;
  billId: string;
  maturityDate: string;
  idempotencyKey: string;
  operatorId: string;
}

export interface ReconcileMaturityResponse {
  billId: string;
  status: BillStatus;
  reconciledAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'BILL_NOT_FOUND'
  | 'BILL_NOT_MATURED'
  | 'BILL_ALREADY_RECONCILED'
  | 'BILL_STATE_CONFLICT';

export class BillError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'BillError';
    this.code = code;
    this.details = details;
  }
}

export interface BillRepo {
  findById(tenantId: string, billId: string): Promise<BillRecord | null>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ReconcileMaturityResponse | null>;
  saveReconciliation(
    tenantId: string,
    billId: string,
    expectedVersion: number,
    reconciledAt: string,
    idempotencyKey: string,
    response: ReconcileMaturityResponse,
  ): Promise<void>;
}

export class InMemoryBillRepo implements BillRepo {
  private readonly bills = new Map<string, BillRecord>();
  private readonly idempotency = new Map<string, ReconcileMaturityResponse>();

  seed(bill: BillRecord): void {
    this.bills.set(`${bill.tenantId}:${bill.billId}`, { ...bill });
  }

  async findById(tenantId: string, billId: string): Promise<BillRecord | null> {
    const found = this.bills.get(`${tenantId}:${billId}`);
    return found ? { ...found } : null;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ReconcileMaturityResponse | null> {
    const found = this.idempotency.get(`${tenantId}:${idempotencyKey}`);
    return found ? { ...found } : null;
  }

  async saveReconciliation(
    tenantId: string,
    billId: string,
    expectedVersion: number,
    reconciledAt: string,
    idempotencyKey: string,
    response: ReconcileMaturityResponse,
  ): Promise<void> {
    const key = `${tenantId}:${billId}`;
    const current = this.bills.get(key);
    if (!current) {
      throw new BillError('BILL_NOT_FOUND', `bill ${billId} not found`);
    }
    if (current.version !== expectedVersion) {
      throw new BillError('BILL_STATE_CONFLICT', `bill ${billId} version conflict`, {
        expectedVersion,
        actualVersion: current.version,
      });
    }
    this.bills.set(key, {
      ...current,
      status: 'RECONCILED',
      reconciledAt,
      version: current.version + 1,
    });
    this.idempotency.set(`${tenantId}:${idempotencyKey}`, { ...response });
  }
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function validateRequest(input: unknown): ReconcileMaturityRequest {
  if (typeof input !== 'object' || input === null) {
    throw new BillError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  const errors: string[] = [];

  if (!isNonEmptyString(raw.tenantId)) {
    errors.push('tenantId is required');
  }
  if (!isNonEmptyString(raw.billId)) {
    errors.push('billId is required');
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    errors.push('idempotencyKey is required');
  }
  if (!isNonEmptyString(raw.operatorId)) {
    errors.push('operatorId is required');
  }
  if (!isNonEmptyString(raw.maturityDate) || !isValidIsoDate(raw.maturityDate)) {
    errors.push('maturityDate must be a valid ISO date (YYYY-MM-DD)');
  }

  if (errors.length > 0) {
    throw new BillError('INVALID_ARGUMENT', 'invalid request', { errors });
  }

  return {
    tenantId: (raw.tenantId as string).trim(),
    billId: (raw.billId as string).trim(),
    maturityDate: raw.maturityDate as string,
    idempotencyKey: (raw.idempotencyKey as string).trim(),
    operatorId: (raw.operatorId as string).trim(),
  };
}

export interface ReconcileMaturityDeps {
  repo: BillRepo;
  now?: () => Date;
  newId?: () => string;
}

export class ReconcileMaturityService {
  private readonly repo: BillRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: ReconcileMaturityDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  async execute(req: ReconcileMaturityRequest): Promise<ReconcileMaturityResponse> {
    const replay = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (replay) {
      return { ...replay, idempotentReplay: true };
    }

    const bill = await this.repo.findById(req.tenantId, req.billId);
    if (!bill) {
      throw new BillError('BILL_NOT_FOUND', `bill ${req.billId} not found`, {
        billId: req.billId,
      });
    }

    if (bill.status === 'RECONCILED') {
      throw new BillError('BILL_ALREADY_RECONCILED', `bill ${req.billId} already reconciled`, {
        billId: req.billId,
      });
    }
    if (bill.status === 'CANCELLED') {
      throw new BillError('BILL_STATE_CONFLICT', `bill ${req.billId} is cancelled`, {
        billId: req.billId,
      });
    }
    if (bill.status !== 'MATURED') {
      throw new BillError('BILL_NOT_MATURED', `bill ${req.billId} is not matured`, {
        billId: req.billId,
        status: bill.status,
      });
    }
    if (bill.maturityDate !== req.maturityDate) {
      throw new BillError('BILL_NOT_MATURED', 'maturityDate does not match bill maturity date', {
        billId: req.billId,
        expected: bill.maturityDate,
        actual: req.maturityDate,
      });
    }

    const reconciledAt = this.now().toISOString();
    const response: ReconcileMaturityResponse = {
      billId: bill.billId,
      status: 'RECONCILED',
      reconciledAt,
      idempotentReplay: false,
    };

    await this.repo.saveReconciliation(
      req.tenantId,
      req.billId,
      bill.version,
      reconciledAt,
      req.idempotencyKey,
      response,
    );

    return response;
  }
}

export interface HandlerResult {
  status: number;
  body: ReconcileMaturityResponse | { code: ErrorCode; message: string; details?: Record<string, unknown> };
}

export interface ReconcileMaturityHandler {
  handle(input: unknown): Promise<HandlerResult>;
}

export function createReconcileMaturityHandler(deps: ReconcileMaturityDeps): ReconcileMaturityHandler {
  const service = new ReconcileMaturityService(deps);

  return {
    async handle(input: unknown): Promise<HandlerResult> {
      try {
        const req = validateRequest(input);
        const result = await service.execute(req);
        return { status: result.idempotentReplay ? 200 : 201, body: result };
      } catch (err) {
        if (err instanceof BillError) {
          const status =
            err.code === 'INVALID_ARGUMENT'
              ? 400
              : err.code === 'BILL_NOT_FOUND'
                ? 404
                : err.code === 'BILL_ALREADY_RECONCILED'
                  ? 409
                  : err.code === 'BILL_NOT_MATURED'
                    ? 422
                    : 409;
          return {
            status,
            body: { code: err.code, message: err.message, details: err.details },
          };
        }
        throw err;
      }
    },
  };
}
