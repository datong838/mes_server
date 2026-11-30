import { randomUUID } from 'node:crypto';

/** 错误码 */
export type ReceiptErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ReceiptErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface BindApprovedPurchaseSourceRequest {
  receiptId: string;
  purchaseOrderId: string;
  purchaseLineId: string;
  boundBy: string;
  idempotencyKey: string;
}

export interface BindApprovedPurchaseSourceResponse {
  bindingId: string;
  receiptId: string;
  purchaseOrderId: string;
  purchaseLineId: string;
  boundBy: string;
  boundAt: string;
  idempotent: boolean;
}

/** 已审批采购来源（冻结表结构投影） */
export interface ApprovedPurchaseSourceRecord {
  purchaseOrderId: string;
  purchaseLineId: string;
  status: 'APPROVED' | 'PENDING' | 'REJECTED';
  approvedAt: string | null;
}

/** 收货单记录 */
export interface ReceiptRecord {
  receiptId: string;
  status: 'DRAFT' | 'POSTED' | 'CANCELLED';
}

/** 绑定记录 */
export interface ReceiptPurchaseBindingRecord {
  bindingId: string;
  receiptId: string;
  purchaseOrderId: string;
  purchaseLineId: string;
  boundBy: string;
  boundAt: string;
  idempotencyKey: string;
}

/** 数据访问层 */
export interface ReceiptRepo {
  getReceipt(receiptId: string): Promise<ReceiptRecord | null>;
  getApprovedPurchaseSource(
    purchaseOrderId: string,
    purchaseLineId: string,
  ): Promise<ApprovedPurchaseSourceRecord | null>;
  findBindingByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<ReceiptPurchaseBindingRecord | null>;
  findBindingByReceipt(
    receiptId: string,
  ): Promise<ReceiptPurchaseBindingRecord | null>;
  insertBinding(
    record: ReceiptPurchaseBindingRecord,
  ): Promise<ReceiptPurchaseBindingRecord>;
}

/** 依赖注入 */
export interface HandlerDeps {
  repo: ReceiptRepo;
  newId?: () => string;
  now?: () => Date;
}

/** 结果类型 */
export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

/** 泛型类型守卫：判断是否为 HandlerError */
export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as HandlerError).code === 'string' &&
    typeof (v as HandlerError).message === 'string'
  );
}

function fail(
  code: ReceiptErrorCode,
  message: string,
  details?: Record<string, unknown>,
): { ok: false; error: HandlerError } {
  const error: HandlerError = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { ok: false, error };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** 入参校验 */
export function validateRequest(
  input: unknown,
): HandlerResult<BindApprovedPurchaseSourceRequest> {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  const receiptId = raw['receiptId'];
  const purchaseOrderId = raw['purchaseOrderId'];
  const purchaseLineId = raw['purchaseLineId'];
  const boundBy = raw['boundBy'];
  const idempotencyKey = raw['idempotencyKey'];

  if (!isNonEmptyString(receiptId)) {
    return fail('INVALID_ARGUMENT', 'receiptId is required');
  }
  if (!isNonEmptyString(purchaseOrderId)) {
    return fail('INVALID_ARGUMENT', 'purchaseOrderId is required');
  }
  if (!isNonEmptyString(purchaseLineId)) {
    return fail('INVALID_ARGUMENT', 'purchaseLineId is required');
  }
  if (!isNonEmptyString(boundBy)) {
    return fail('INVALID_ARGUMENT', 'boundBy is required');
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required');
  }

  return {
    ok: true,
    value: {
      receiptId: receiptId.trim(),
      purchaseOrderId: purchaseOrderId.trim(),
      purchaseLineId: purchaseLineId.trim(),
      boundBy: boundBy.trim(),
      idempotencyKey: idempotencyKey.trim(),
    },
  };
}

/** 业务编排 */
export async function bindApprovedPurchaseSource(
  deps: HandlerDeps,
  input: unknown,
): Promise<HandlerResult<BindApprovedPurchaseSourceResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  try {
    // 幂等：先按 idempotencyKey 查已有绑定
    const existingByKey = await deps.repo.findBindingByIdempotencyKey(
      req.idempotencyKey,
    );
    if (existingByKey !== null) {
      if (
        existingByKey.receiptId !== req.receiptId ||
        existingByKey.purchaseOrderId !== req.purchaseOrderId ||
        existingByKey.purchaseLineId !== req.purchaseLineId
      ) {
        return fail(
          'CONFLICT',
          'idempotencyKey already used for a different binding',
          { idempotencyKey: req.idempotencyKey },
        );
      }
      return {
        ok: true,
        value: {
          bindingId: existingByKey.bindingId,
          receiptId: existingByKey.receiptId,
          purchaseOrderId: existingByKey.purchaseOrderId,
          purchaseLineId: existingByKey.purchaseLineId,
          boundBy: existingByKey.boundBy,
          boundAt: existingByKey.boundAt,
          idempotent: true,
        },
      };
    }

    const receipt = await deps.repo.getReceipt(req.receiptId);
    if (receipt === null) {
      return fail('NOT_FOUND', 'receipt not found', {
        receiptId: req.receiptId,
      });
    }
    if (receipt.status === 'CANCELLED') {
      return fail('CONFLICT', 'receipt is cancelled', {
        receiptId: req.receiptId,
      });
    }

    const source = await deps.repo.getApprovedPurchaseSource(
      req.purchaseOrderId,
      req.purchaseLineId,
    );
    if (source === null) {
      return fail('NOT_FOUND', 'purchase source not found', {
        purchaseOrderId: req.purchaseOrderId,
        purchaseLineId: req.purchaseLineId,
      });
    }
    if (source.status !== 'APPROVED' || source.approvedAt === null) {
      return fail('CONFLICT', 'purchase source is not approved', {
        purchaseOrderId: req.purchaseOrderId,
        purchaseLineId: req.purchaseLineId,
        status: source.status,
      });
    }

    const existingByReceipt = await deps.repo.findBindingByReceipt(
      req.receiptId,
    );
    if (existingByReceipt !== null) {
      return fail('CONFLICT', 'receipt already bound to a purchase source', {
        receiptId: req.receiptId,
        bindingId: existingByReceipt.bindingId,
      });
    }

    const record: ReceiptPurchaseBindingRecord = {
      bindingId: newId(),
      receiptId: req.receiptId,
      purchaseOrderId: req.purchaseOrderId,
      purchaseLineId: req.purchaseLineId,
      boundBy: req.boundBy,
      boundAt: now().toISOString(),
      idempotencyKey: req.idempotencyKey,
    };

    const inserted = await deps.repo.insertBinding(record);

    return {
      ok: true,
      value: {
        bindingId: inserted.bindingId,
        receiptId: inserted.receiptId,
        purchaseOrderId: inserted.purchaseOrderId,
        purchaseLineId: inserted.purchaseLineId,
        boundBy: inserted.boundBy,
        boundAt: inserted.boundAt,
        idempotent: false,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return fail('INTERNAL', 'failed to bind approved purchase source', {
      reason: message,
    });
  }
}

export default bindApprovedPurchaseSource;
