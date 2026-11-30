import { randomUUID } from 'node:crypto';

/** 采购订单草稿行 */
export interface PurchaseOrderDraftLine {
  lineId: string;
  skuId: string;
  quantity: number;
  unitPrice: number;
}

/** 修订草稿请求 */
export interface ReviseDraftRequest {
  orderId: string;
  expectedVersion: number;
  idempotencyKey: string;
  lines: PurchaseOrderDraftLine[];
  remark?: string;
}

/** 修订草稿回执 */
export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revised' | 'replayed';
  orderId: string;
  version: number;
  totalAmount: number;
}

/** 错误码 */
export type ReviseDraftErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

/** 业务错误 */
export class ReviseDraftError extends Error {
  readonly code: ReviseDraftErrorCode;

  constructor(code: ReviseDraftErrorCode, message: string) {
    super(message);
    this.name = 'ReviseDraftError';
    this.code = code;
  }
}

/** 类型守卫：入参泛型化，避免收窄失败 */
export function isReviseDraftError<T>(v: T | ReviseDraftError): v is ReviseDraftError {
  return v instanceof ReviseDraftError;
}

/** 已持久化的订单草稿 */
export interface StoredOrderDraft {
  orderId: string;
  version: number;
  lines: PurchaseOrderDraftLine[];
  remark?: string;
  totalAmount: number;
}

/** 幂等记录 */
export interface IdempotencyRecord {
  idempotencyKey: string;
  orderId: string;
  version: number;
  totalAmount: number;
  receiptId: string;
}

/** 数据访问层 */
export interface PurchaseOrderRepo {
  findDraft(orderId: string): Promise<StoredOrderDraft | null>;
  saveDraft(draft: StoredOrderDraft): Promise<void>;
  findIdempotency(key: string): Promise<IdempotencyRecord | null>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

/** 依赖注入 */
export interface ReviseDraftDeps {
  repo: PurchaseOrderRepo;
  newId?: () => string;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validateLine(raw: unknown, index: number): PurchaseOrderDraftLine {
  if (raw == null || typeof raw !== 'object') {
    throw new ReviseDraftError('INVALID_ARGUMENT', `lines[${index}] 必须是对象`);
  }
  const line = raw as Record<string, unknown>;
  if (!isNonEmptyString(line.lineId)) {
    throw new ReviseDraftError('INVALID_ARGUMENT', `lines[${index}].lineId 非法`);
  }
  if (!isNonEmptyString(line.skuId)) {
    throw new ReviseDraftError('INVALID_ARGUMENT', `lines[${index}].skuId 非法`);
  }
  if (!isFiniteNumber(line.quantity) || line.quantity <= 0) {
    throw new ReviseDraftError('INVALID_ARGUMENT', `lines[${index}].quantity 非法`);
  }
  if (!isFiniteNumber(line.unitPrice) || line.unitPrice < 0) {
    throw new ReviseDraftError('INVALID_ARGUMENT', `lines[${index}].unitPrice 非法`);
  }
  return {
    lineId: line.lineId,
    skuId: line.skuId,
    quantity: line.quantity,
    unitPrice: line.unitPrice,
  };
}

/** 入参校验（handler 层） */
export function validateReviseDraftRequest(raw: unknown): ReviseDraftRequest {
  if (raw == null || typeof raw !== 'object') {
    throw new ReviseDraftError('INVALID_ARGUMENT', '请求体必须是对象');
  }
  const req = raw as Record<string, unknown>;
  if (!isNonEmptyString(req.orderId)) {
    throw new ReviseDraftError('INVALID_ARGUMENT', 'orderId 非法');
  }
  if (!isFiniteNumber(req.expectedVersion) || !Number.isInteger(req.expectedVersion) || req.expectedVersion < 1) {
    throw new ReviseDraftError('INVALID_ARGUMENT', 'expectedVersion 非法');
  }
  if (!isNonEmptyString(req.idempotencyKey)) {
    throw new ReviseDraftError('INVALID_ARGUMENT', 'idempotencyKey 非法');
  }
  if (!Array.isArray(req.lines) || req.lines.length === 0) {
    throw new ReviseDraftError('INVALID_ARGUMENT', 'lines 必须为非空数组');
  }
  const lines = req.lines.map((line, index) => validateLine(line, index));
  const seen = new Set<string>();
  for (const line of lines) {
    if (seen.has(line.lineId)) {
      throw new ReviseDraftError('INVALID_ARGUMENT', `lineId 重复: ${line.lineId}`);
    }
    seen.add(line.lineId);
  }
  if (req.remark !== undefined && typeof req.remark !== 'string') {
    throw new ReviseDraftError('INVALID_ARGUMENT', 'remark 必须是字符串');
  }
  const result: ReviseDraftRequest = {
    orderId: req.orderId,
    expectedVersion: req.expectedVersion,
    idempotencyKey: req.idempotencyKey,
    lines,
  };
  if (typeof req.remark === 'string') {
    result.remark = req.remark;
  }
  return result;
}

function computeTotal(lines: PurchaseOrderDraftLine[]): number {
  let total = 0;
  for (const line of lines) {
    total += line.quantity * line.unitPrice;
  }
  return Math.round(total * 100) / 100;
}

/** 业务层：修订草稿 */
export async function reviseDraft(
  req: ReviseDraftRequest,
  deps: ReviseDraftDeps,
): Promise<ReviseDraftResponse> {
  const newId = deps.newId ?? randomUUID;

  const existingRecord = await deps.repo.findIdempotency(req.idempotencyKey);
  if (existingRecord) {
    if (existingRecord.orderId !== req.orderId) {
      throw new ReviseDraftError('IDEMPOTENCY_CONFLICT', '幂等键已被其他订单使用');
    }
    return {
      receiptId: existingRecord.receiptId,
      idempotencyKey: existingRecord.idempotencyKey,
      resultKind: 'replayed',
      orderId: existingRecord.orderId,
      version: existingRecord.version,
      totalAmount: existingRecord.totalAmount,
    };
  }

  const draft = await deps.repo.findDraft(req.orderId);
  if (!draft) {
    throw new ReviseDraftError('ORDER_NOT_FOUND', `订单不存在: ${req.orderId}`);
  }
  if (draft.version !== req.expectedVersion) {
    throw new ReviseDraftError(
      'VERSION_CONFLICT',
      `版本冲突: 期望 ${req.expectedVersion}，实际 ${draft.version}`,
    );
  }

  const totalAmount = computeTotal(req.lines);
  const nextVersion = draft.version + 1;
  const updated: StoredOrderDraft = {
    orderId: draft.orderId,
    version: nextVersion,
    lines: req.lines,
    totalAmount,
  };
  if (req.remark !== undefined) {
    updated.remark = req.remark;
  }
  await deps.repo.saveDraft(updated);

  const receiptId = newId();
  await deps.repo.saveIdempotency({
    idempotencyKey: req.idempotencyKey,
    orderId: updated.orderId,
    version: updated.version,
    totalAmount: updated.totalAmount,
    receiptId,
  });

  return {
    receiptId,
    idempotencyKey: req.idempotencyKey,
    resultKind: 'revised',
    orderId: updated.orderId,
    version: updated.version,
    totalAmount: updated.totalAmount,
  };
}

/** handler 层：校验 + 编排 */
export async function handler(raw: unknown, deps: ReviseDraftDeps): Promise<ReviseDraftResponse> {
  const req = validateReviseDraftRequest(raw);
  return reviseDraft(req, deps);
}

/** 内存版 repo，便于测试与本地运行 */
export function createInMemoryRepo(seed?: StoredOrderDraft[]): PurchaseOrderRepo {
  const drafts = new Map<string, StoredOrderDraft>();
  const idempotency = new Map<string, IdempotencyRecord>();
  if (seed) {
    for (const d of seed) {
      drafts.set(d.orderId, { ...d, lines: d.lines.map((l) => ({ ...l })) });
    }
  }
  return {
    async findDraft(orderId: string): Promise<StoredOrderDraft | null> {
      const found = drafts.get(orderId);
      if (!found) {
        return null;
      }
      return { ...found, lines: found.lines.map((l) => ({ ...l })) };
    },
    async saveDraft(draft: StoredOrderDraft): Promise<void> {
      drafts.set(draft.orderId, { ...draft, lines: draft.lines.map((l) => ({ ...l })) });
    },
    async findIdempotency(key: string): Promise<IdempotencyRecord | null> {
      const found = idempotency.get(key);
      return found ? { ...found } : null;
    },
    async saveIdempotency(record: IdempotencyRecord): Promise<void> {
      idempotency.set(record.idempotencyKey, { ...record });
    },
  };
}
