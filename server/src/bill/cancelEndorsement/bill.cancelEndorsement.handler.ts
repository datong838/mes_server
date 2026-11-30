import { randomUUID } from 'node:crypto';

export type BillStatus = 'DRAFT' | 'ISSUED' | 'ENDORSED' | 'CANCELLED';

export interface EndorsementRecord {
  endorsementId: string;
  billId: string;
  fromParty: string;
  toParty: string;
  endorsedAt: string;
  status: 'ACTIVE' | 'CANCELLED';
}

export interface BillRecord {
  billId: string;
  status: BillStatus;
  endorsements: EndorsementRecord[];
  updatedAt: string;
}

export interface CancelEndorsementRequest {
  billId: string;
  endorsementId: string;
  reason: string;
  operatorId: string;
  requestId?: string;
}

export interface CancelEndorsementResponse {
  billId: string;
  endorsementId: string;
  billStatus: BillStatus;
  endorsementStatus: 'CANCELLED';
  cancelledAt: string;
}

export type BillErrorCode =
  | 'INVALID_ARGUMENT'
  | 'BILL_NOT_FOUND'
  | 'ENDORSEMENT_NOT_FOUND'
  | 'ENDORSEMENT_ALREADY_CANCELLED'
  | 'BILL_STATUS_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface BillError {
  code: BillErrorCode;
  message: string;
  details?: Record<string, string>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: BillError };

export function isBillError<T>(v: T | BillError): v is BillError {
  if (v == null || typeof v !== 'object') return false;
  const candidate = v as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

export interface BillRepo {
  findBill(billId: string): Promise<BillRecord | null>;
  saveBill(bill: BillRecord): Promise<void>;
  findIdempotentResult(requestId: string): Promise<CancelEndorsementResponse | null>;
  saveIdempotentResult(requestId: string, result: CancelEndorsementResponse): Promise<void>;
}

export interface HandlerDeps {
  repo: BillRepo;
  newId?: () => string;
  now?: () => Date;
}

function err(code: BillErrorCode, message: string, details?: Record<string, string>): BillError {
  return details === undefined ? { code, message } : { code, message, details };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<CancelEndorsementRequest> {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: err('INVALID_ARGUMENT', 'request body must be an object') };
  }
  const raw = input as Record<string, unknown>;
  const missing: Record<string, string> = {};
  if (!isNonEmptyString(raw.billId)) missing.billId = 'required non-empty string';
  if (!isNonEmptyString(raw.endorsementId)) missing.endorsementId = 'required non-empty string';
  if (!isNonEmptyString(raw.reason)) missing.reason = 'required non-empty string';
  if (!isNonEmptyString(raw.operatorId)) missing.operatorId = 'required non-empty string';
  if (raw.requestId !== undefined && !isNonEmptyString(raw.requestId)) {
    missing.requestId = 'must be non-empty string when provided';
  }
  if (Object.keys(missing).length > 0) {
    return { ok: false, error: err('INVALID_ARGUMENT', 'invalid request payload', missing) };
  }
  const req: CancelEndorsementRequest = {
    billId: raw.billId as string,
    endorsementId: raw.endorsementId as string,
    reason: raw.reason as string,
    operatorId: raw.operatorId as string,
  };
  if (isNonEmptyString(raw.requestId)) {
    req.requestId = raw.requestId;
  }
  return { ok: true, value: req };
}

export function createCancelEndorsementHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function cancelEndorsement(input: unknown): Promise<HandlerResult<CancelEndorsementResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) return validated;
    const req = validated.value;

    if (req.requestId !== undefined) {
      const cached = await deps.repo.findIdempotentResult(req.requestId);
      if (cached !== null) {
        if (cached.billId !== req.billId || cached.endorsementId !== req.endorsementId) {
          return {
            ok: false,
            error: err('IDEMPOTENCY_CONFLICT', 'requestId already used for a different cancellation', {
              requestId: req.requestId,
            }),
          };
        }
        return { ok: true, value: cached };
      }
    }

    const bill = await deps.repo.findBill(req.billId);
    if (bill === null) {
      return { ok: false, error: err('BILL_NOT_FOUND', 'bill not found', { billId: req.billId }) };
    }

    const endorsement = bill.endorsements.find((e) => e.endorsementId === req.endorsementId);
    if (endorsement === undefined) {
      return {
        ok: false,
        error: err('ENDORSEMENT_NOT_FOUND', 'endorsement not found on bill', {
          billId: req.billId,
          endorsementId: req.endorsementId,
        }),
      };
    }

    if (endorsement.status === 'CANCELLED') {
      return {
        ok: false,
        error: err('ENDORSEMENT_ALREADY_CANCELLED', 'endorsement already cancelled', {
          endorsementId: req.endorsementId,
        }),
      };
    }

    if (bill.status === 'CANCELLED' || bill.status === 'DRAFT') {
      return {
        ok: false,
        error: err('BILL_STATUS_CONFLICT', 'bill status does not allow endorsement cancellation', {
          billId: req.billId,
          status: bill.status,
        }),
      };
    }

    const cancelledAt = now().toISOString();
    const updatedEndorsements: EndorsementRecord[] = bill.endorsements.map((e) =>
      e.endorsementId === req.endorsementId ? { ...e, status: 'CANCELLED' as const } : e,
    );
    const activeCount = updatedEndorsements.filter((e) => e.status === 'ACTIVE').length;
    const nextStatus: BillStatus = activeCount > 0 ? 'ENDORSED' : 'ISSUED';

    const updatedBill: BillRecord = {
      ...bill,
      status: nextStatus,
      endorsements: updatedEndorsements,
      updatedAt: cancelledAt,
    };
    await deps.repo.saveBill(updatedBill);

    const response: CancelEndorsementResponse = {
      billId: req.billId,
      endorsementId: req.endorsementId,
      billStatus: nextStatus,
      endorsementStatus: 'CANCELLED',
      cancelledAt,
    };

    if (req.requestId !== undefined) {
      await deps.repo.saveIdempotentResult(req.requestId, response);
    }

    void newId;
    return { ok: true, value: response };
  };
}

export type CancelEndorsementHandler = ReturnType<typeof createCancelEndorsementHandler>;
