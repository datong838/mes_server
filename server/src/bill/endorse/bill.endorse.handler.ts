import { randomUUID } from 'node:crypto';

/**
 * bill.endorse — 票据背书（模块 M-bill，域 bill）
 *
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 三层合并在本文件内，但职责边界清晰，错误码统一。
 */

// ---------------------------------------------------------------------------
// 错误码与错误类型
// ---------------------------------------------------------------------------

export const BillEndorseErrorCode = {
  INVALID_ARGUMENT: 'BILL_ENDORSE_INVALID_ARGUMENT',
  BILL_NOT_FOUND: 'BILL_ENDORSE_BILL_NOT_FOUND',
  BILL_NOT_ENDORSABLE: 'BILL_ENDORSE_BILL_NOT_ENDORSABLE',
  ENDORSEE_INVALID: 'BILL_ENDORSE_ENDORSEE_INVALID',
  AMOUNT_EXCEEDS: 'BILL_ENDORSE_AMOUNT_EXCEEDS',
  DUPLICATE_REQUEST: 'BILL_ENDORSE_DUPLICATE_REQUEST',
  CONFLICT: 'BILL_ENDORSE_CONFLICT',
  INTERNAL: 'BILL_ENDORSE_INTERNAL',
} as const;

export type BillEndorseErrorCode =
  (typeof BillEndorseErrorCode)[keyof typeof BillEndorseErrorCode];

export class BillEndorseError extends Error {
  readonly code: BillEndorseErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: BillEndorseErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BillEndorseError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/** 泛型化类型守卫：入参必须泛型，避免收窄失败。 */
export function isBillEndorseError<T>(v: T | BillEndorseError): v is BillEndorseError {
  return v instanceof BillEndorseError;
}

// ---------------------------------------------------------------------------
// 领域类型
// ---------------------------------------------------------------------------

export type BillStatus = 'ISSUED' | 'ENDORSED' | 'DISCOUNTED' | 'SETTLED' | 'VOID';

export interface BillRecord {
  readonly billId: string;
  readonly billNo: string;
  readonly tenantId: string;
  readonly drawerId: string;
  readonly holderId: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly status: BillStatus;
  readonly dueDate: string;
  readonly version: number;
}

export interface EndorsementRecord {
  readonly endorsementId: string;
  readonly billId: string;
  readonly tenantId: string;
  readonly fromHolderId: string;
  readonly toHolderId: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly requestId: string;
  readonly endorsedAt: string;
}

export interface EndorseBillRequest {
  readonly tenantId: string;
  readonly billId: string;
  readonly endorseeId: string;
  readonly amountCents: number;
  readonly requestId: string;
  readonly remark?: string;
}

export interface EndorseBillResponse {
  readonly endorsementId: string;
  readonly billId: string;
  readonly billNo: string;
  readonly status: BillStatus;
  readonly fromHolderId: string;
  readonly toHolderId: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly endorsedAt: string;
  readonly version: number;
}

// ---------------------------------------------------------------------------
// repo 层（数据访问抽象，内存实现，可替换为真实 DB 适配器）
// ---------------------------------------------------------------------------

export interface BillEndorseRepo {
  findBill(tenantId: string, billId: string): Promise<BillRecord | null>;
  findEndorsementByRequestId(
    tenantId: string,
    requestId: string,
  ): Promise<EndorsementRecord | null>;
  saveEndorsement(
    endorsement: EndorsementRecord,
    expectedBillVersion: number,
  ): Promise<BillRecord>;
}

export class InMemoryBillEndorseRepo implements BillEndorseRepo {
  private readonly bills = new Map<string, BillRecord>();
  private readonly endorsements = new Map<string, EndorsementRecord>();

  constructor(seedBills: readonly BillRecord[] = []) {
    for (const bill of seedBills) {
      this.bills.set(this.billKey(bill.tenantId, bill.billId), bill);
    }
  }

  private billKey(tenantId: string, billId: string): string {
    return `${tenantId}::${billId}`;
  }

  private requestKey(tenantId: string, requestId: string): string {
    return `${tenantId}::req::${requestId}`;
  }

  async findBill(tenantId: string, billId: string): Promise<BillRecord | null> {
    return this.bills.get(this.billKey(tenantId, billId)) ?? null;
  }

  async findEndorsementByRequestId(
    tenantId: string,
    requestId: string,
  ): Promise<EndorsementRecord | null> {
    return this.endorsements.get(this.requestKey(tenantId, requestId)) ?? null;
  }

  async saveEndorsement(
    endorsement: EndorsementRecord,
    expectedBillVersion: number,
  ): Promise<BillRecord> {
    const key = this.billKey(endorsement.tenantId, endorsement.billId);
    const current = this.bills.get(key);
    if (current === undefined) {
      throw new BillEndorseError(
        BillEndorseErrorCode.BILL_NOT_FOUND,
        `bill not found: ${endorsement.billId}`,
      );
    }
    if (current.version !== expectedBillVersion) {
      throw new BillEndorseError(
        BillEndorseErrorCode.CONFLICT,
        `bill version conflict: expected ${expectedBillVersion}, actual ${current.version}`,
      );
    }
    const updated: BillRecord = {
      ...current,
      holderId: endorsement.toHolderId,
      status: 'ENDORSED',
      version: current.version + 1,
    };
    this.bills.set(key, updated);
    this.endorsements.set(
      this.requestKey(endorsement.tenantId, endorsement.requestId),
      endorsement,
    );
    return updated;
  }
}

// ---------------------------------------------------------------------------
// 依赖注入
// ---------------------------------------------------------------------------

export interface BillEndorseDeps {
  readonly repo: BillEndorseRepo;
  readonly newId?: () => string;
  readonly now?: () => Date;
}

// ---------------------------------------------------------------------------
// 入参校验（handler 层）
// ---------------------------------------------------------------------------

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPositiveInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function assertEndorseRequest(input: unknown): asserts input is EndorseBillRequest {
  if (input === null || typeof input !== 'object') {
    throw new BillEndorseError(
      BillEndorseErrorCode.INVALID_ARGUMENT,
      'request body must be an object',
    );
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw['tenantId'])) {
    throw new BillEndorseError(
      BillEndorseErrorCode.INVALID_ARGUMENT,
      'tenantId is required',
      { field: 'tenantId' },
    );
  }
  if (!isNonEmptyString(raw['billId'])) {
    throw new BillEndorseError(
      BillEndorseErrorCode.INVALID_ARGUMENT,
      'billId is required',
      { field: 'billId' },
    );
  }
  if (!isNonEmptyString(raw['endorseeId'])) {
    throw new BillEndorseError(
      BillEndorseErrorCode.INVALID_ARGUMENT,
      'endorseeId is required',
      { field: 'endorseeId' },
    );
  }
  if (!isPositiveInteger(raw['amountCents'])) {
    throw new BillEndorseError(
      BillEndorseErrorCode.INVALID_ARGUMENT,
      'amountCents must be a positive integer',
      { field: 'amountCents' },
    );
  }
  if (!isNonEmptyString(raw['requestId'])) {
    throw new BillEndorseError(
      BillEndorseErrorCode.INVALID_ARGUMENT,
      'requestId is required',
      { field: 'requestId' },
    );
  }
  if (raw['remark'] !== undefined && typeof raw['remark'] !== 'string') {
    throw new BillEndorseError(
      BillEndorseErrorCode.INVALID_ARGUMENT,
      'remark must be a string when provided',
      { field: 'remark' },
    );
  }
}

// ---------------------------------------------------------------------------
// service 层（业务规则）
// ---------------------------------------------------------------------------

const ENDORSABLE_STATUSES: readonly BillStatus[] = ['ISSUED', 'ENDORSED'];

export interface BillEndorseService {
  endorse(input: EndorseBillRequest): Promise<EndorseBillResponse>;
}

export function createBillEndorseService(deps: BillEndorseDeps): BillEndorseService {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return {
    async endorse(input: EndorseBillRequest): Promise<EndorseBillResponse> {
      // 幂等：同一 tenant + requestId 已处理则直接返回既有结果
      const existing = await deps.repo.findEndorsementByRequestId(
        input.tenantId,
        input.requestId,
      );
      if (existing !== null) {
        const bill = await deps.repo.findBill(input.tenantId, existing.billId);
        if (bill === null) {
          throw new BillEndorseError(
            BillEndorseErrorCode.BILL_NOT_FOUND,
            `bill not found for existing endorsement: ${existing.billId}`,
          );
        }
        return {
          endorsementId: existing.endorsementId,
          billId: existing.billId,
          billNo: bill.billNo,
          status: bill.status,
          fromHolderId: existing.fromHolderId,
          toHolderId: existing.toHolderId,
          amountCents: existing.amountCents,
          currency: existing.currency,
          endorsedAt: existing.endorsedAt,
          version: bill.version,
        };
      }

      const bill = await deps.repo.findBill(input.tenantId, input.billId);
      if (bill === null) {
        throw new BillEndorseError(
          BillEndorseErrorCode.BILL_NOT_FOUND,
          `bill not found: ${input.billId}`,
          { billId: input.billId },
        );
      }

      if (!ENDORSABLE_STATUSES.includes(bill.status)) {
        throw new BillEndorseError(
          BillEndorseErrorCode.BILL_NOT_ENDORSABLE,
          `bill status ${bill.status} is not endorsable`,
          { billId: bill.billId, status: bill.status },
        );
      }

      if (input.endorseeId === bill.holderId) {
        throw new BillEndorseError(
          BillEndorseErrorCode.ENDORSEE_INVALID,
          'endorsee must differ from current holder',
          { billId: bill.billId, endorseeId: input.endorseeId },
        );
      }

      if (input.amountCents > bill.amountCents) {
        throw new BillEndorseError(
          BillEndorseErrorCode.AMOUNT_EXCEEDS,
          `endorse amount ${input.amountCents} exceeds bill amount ${bill.amountCents}`,
          { billId: bill.billId, amountCents: input.amountCents },
        );
      }

      const endorsedAt = now().toISOString();
      const endorsement: EndorsementRecord = {
        endorsementId: newId(),
        billId: bill.billId,
        tenantId: bill.tenantId,
        fromHolderId: bill.holderId,
        toHolderId: input.endorseeId,
        amountCents: input.amountCents,
        currency: bill.currency,
        requestId: input.requestId,
        endorsedAt,
      };

      const updatedBill = await deps.repo.saveEndorsement(
        endorsement,
        bill.version,
      );

      return {
        endorsementId: endorsement.endorsementId,
        billId: updatedBill.billId,
        billNo: updatedBill.billNo,
        status: updatedBill.status,
        fromHolderId: endorsement.fromHolderId,
        toHolderId: endorsement.toHolderId,
        amountCents: endorsement.amountCents,
        currency: endorsement.currency,
        endorsedAt: endorsement.endorsedAt,
        version: updatedBill.version,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// handler 层（入参校验 + 编排 + 错误码映射）
// ---------------------------------------------------------------------------

export interface HandlerResult<T> {
  readonly ok: boolean;
  readonly status: number;
  readonly data?: T;
  readonly error?: { readonly code: BillEndorseErrorCode; readonly message: string };
}

export interface BillEndorseHandler {
  handle(input: unknown): Promise<HandlerResult<EndorseBillResponse>>;
}

export function createBillEndorseHandler(deps: BillEndorseDeps): BillEndorseHandler {
  const service = createBillEndorseService(deps);

  return {
    async handle(input: unknown): Promise<HandlerResult<EndorseBillResponse>> {
      try {
        assertEndorseRequest(input);
        const data = await service.endorse(input);
        return { ok: true, status: 200, data };
      } catch (err: unknown) {
        if (isBillEndorseError(err)) {
          const status = mapErrorToStatus(err.code);
          return {
            ok: false,
            status,
            error: { code: err.code, message: err.message },
          };
        }
        const message = err instanceof Error ? err.message : 'unknown error';
        return {
          ok: false,
          status: 500,
          error: { code: BillEndorseErrorCode.INTERNAL, message },
        };
      }
    },
  };
}

function mapErrorToStatus(code: BillEndorseErrorCode): number {
  switch (code) {
    case BillEndorseErrorCode.INVALID_ARGUMENT:
      return 400;
    case BillEndorseErrorCode.BILL_NOT_FOUND:
      return 404;
    case BillEndorseErrorCode.BILL_NOT_ENDORSABLE:
    case BillEndorseErrorCode.ENDORSEE_INVALID:
    case BillEndorseErrorCode.AMOUNT_EXCEEDS:
      return 422;
    case BillEndorseErrorCode.DUPLICATE_REQUEST:
    case BillEndorseErrorCode.CONFLICT:
      return 409;
    case BillEndorseErrorCode.INTERNAL:
    default:
      return 500;
  }
}
