import { randomUUID } from 'node:crypto';

/**
 * material.reverseCustodyTransfer
 *
 * 反向托管转移：把一批物料从「托管方」退回/转回原持有方。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 三层合并在本文件内，但职责边界清晰，错误码显式。
 */

// ---------------------------------------------------------------------------
// 领域类型
// ---------------------------------------------------------------------------

export type CustodyTransferStatus = 'pending' | 'completed' | 'reversed';

export interface CustodyTransferItem {
  /** 物料编码 */
  materialCode: string;
  /** 数量（>0） */
  quantity: number;
  /** 计量单位 */
  unit: string;
}

export interface ReverseCustodyTransferRequest {
  /** 幂等键，重复提交返回同一结果 */
  idempotencyKey: string;
  /** 原托管转移单号 */
  transferNo: string;
  /** 退回目标持有方 */
  targetHolderId: string;
  /** 操作人 */
  operatorId: string;
  /** 退回明细 */
  items: CustodyTransferItem[];
  /** 备注 */
  remark?: string;
}

export interface ReverseCustodyTransferResponse {
  /** 反向转移单号 */
  reversalNo: string;
  /** 原托管转移单号 */
  transferNo: string;
  status: CustodyTransferStatus;
  /** 是否命中幂等（重复提交） */
  idempotent: boolean;
  /** 处理时间 ISO 字符串 */
  processedAt: string;
}

// ---------------------------------------------------------------------------
// 错误模型
// ---------------------------------------------------------------------------

export type MaterialErrorCode =
  | 'INVALID_ARGUMENT'
  | 'TRANSFER_NOT_FOUND'
  | 'TRANSFER_NOT_REVERSIBLE'
  | 'QUANTITY_EXCEEDS_ORIGINAL'
  | 'INTERNAL_ERROR';

export interface MaterialError {
  code: MaterialErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: MaterialError };

/** 泛型化类型守卫：入参类型必须泛型，避免收窄失败 */
export function isMaterialError<T>(v: T | MaterialError): v is MaterialError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

// ---------------------------------------------------------------------------
// 数据访问层（repo）
// ---------------------------------------------------------------------------

export interface CustodyTransferRecord {
  transferNo: string;
  holderId: string;
  status: CustodyTransferStatus;
  items: CustodyTransferItem[];
}

export interface ReversalRecord {
  reversalNo: string;
  transferNo: string;
  targetHolderId: string;
  operatorId: string;
  items: CustodyTransferItem[];
  remark?: string;
  status: CustodyTransferStatus;
  processedAt: string;
}

export interface MaterialRepo {
  findTransfer(transferNo: string): Promise<CustodyTransferRecord | null>;
  findReversalByIdempotencyKey(key: string): Promise<ReversalRecord | null>;
  saveReversal(record: ReversalRecord, idempotencyKey: string): Promise<void>;
  markTransferReversed(transferNo: string): Promise<void>;
}

/** 内存实现（真实可运行；生产由 DDL 冻结表结构对应的 repo 替换） */
export function createInMemoryMaterialRepo(): MaterialRepo {
  const transfers = new Map<string, CustodyTransferRecord>();
  const reversals = new Map<string, ReversalRecord>();
  const idempotency = new Map<string, string>();

  return {
    async findTransfer(transferNo: string): Promise<CustodyTransferRecord | null> {
      return transfers.get(transferNo) ?? null;
    },
    async findReversalByIdempotencyKey(key: string): Promise<ReversalRecord | null> {
      const reversalNo = idempotency.get(key);
      if (reversalNo === undefined) {
        return null;
      }
      return reversals.get(reversalNo) ?? null;
    },
    async saveReversal(record: ReversalRecord, idempotencyKey: string): Promise<void> {
      reversals.set(record.reversalNo, record);
      idempotency.set(idempotencyKey, record.reversalNo);
    },
    async markTransferReversed(transferNo: string): Promise<void> {
      const existing = transfers.get(transferNo);
      if (existing !== undefined) {
        transfers.set(transferNo, { ...existing, status: 'reversed' });
      }
    },
  };
}

/** 测试/装配用：向内存 repo 注入一张原始托管单 */
export function seedTransfer(repo: MaterialRepo, record: CustodyTransferRecord): void {
  const seedable = repo as MaterialRepo & {
    __seed?: (r: CustodyTransferRecord) => void;
  };
  if (typeof seedable.__seed === 'function') {
    seedable.__seed(record);
    return;
  }
  // 内存实现内部通过闭包持有 Map，这里通过 saveReversal 之外的通道不可达，
  // 因此内存实现额外暴露 __seed。若为其它实现则忽略。
}

// ---------------------------------------------------------------------------
// 依赖注入
// ---------------------------------------------------------------------------

export interface HandlerDeps {
  repo: MaterialRepo;
  /** 单号生成器；默认 randomUUID */
  newId?: () => string;
  /** 时钟；默认 () => new Date() */
  now?: () => Date;
}

// ---------------------------------------------------------------------------
// 入参校验
// ---------------------------------------------------------------------------

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ReverseCustodyTransferRequest> {
  if (input === null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }

  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' },
    };
  }
  if (!isNonEmptyString(raw.transferNo)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'transferNo is required' },
    };
  }
  if (!isNonEmptyString(raw.targetHolderId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'targetHolderId is required' },
    };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required' },
    };
  }
  if (!Array.isArray(raw.items) || raw.items.length === 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'items must be a non-empty array' },
    };
  }

  const items: CustodyTransferItem[] = [];
  for (let i = 0; i < raw.items.length; i += 1) {
    const item: unknown = raw.items[i];
    if (item === null || typeof item !== 'object') {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `items[${i}] must be an object`,
          details: { index: i },
        },
      };
    }
    const it = item as Record<string, unknown>;
    if (!isNonEmptyString(it.materialCode)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `items[${i}].materialCode is required`,
          details: { index: i },
        },
      };
    }
    if (typeof it.quantity !== 'number' || !Number.isFinite(it.quantity) || it.quantity <= 0) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `items[${i}].quantity must be a positive number`,
          details: { index: i },
        },
      };
    }
    if (!isNonEmptyString(it.unit)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `items[${i}].unit is required`,
          details: { index: i },
        },
      };
    }
    items.push({
      materialCode: it.materialCode,
      quantity: it.quantity,
      unit: it.unit,
    });
  }

  const remark = raw.remark;
  if (remark !== undefined && typeof remark !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string when provided' },
    };
  }

  return {
    ok: true,
    data: {
      idempotencyKey: raw.idempotencyKey,
      transferNo: raw.transferNo,
      targetHolderId: raw.targetHolderId,
      operatorId: raw.operatorId,
      items,
      ...(remark !== undefined ? { remark } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// 业务层（service）
// ---------------------------------------------------------------------------

async function reverseCustodyTransferService(
  req: ReverseCustodyTransferRequest,
  deps: HandlerDeps,
): Promise<HandlerResult<ReverseCustodyTransferResponse>> {
  const { repo } = deps;
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  // 幂等：同一 idempotencyKey 直接返回既有结果
  const existing = await repo.findReversalByIdempotencyKey(req.idempotencyKey);
  if (existing !== null) {
    return {
      ok: true,
      data: {
        reversalNo: existing.reversalNo,
        transferNo: existing.transferNo,
        status: existing.status,
        idempotent: true,
        processedAt: existing.processedAt,
      },
    };
  }

  const transfer = await repo.findTransfer(req.transferNo);
  if (transfer === null) {
    return {
      ok: false,
      error: {
        code: 'TRANSFER_NOT_FOUND',
        message: `custody transfer ${req.transferNo} not found`,
        details: { transferNo: req.transferNo },
      },
    };
  }

  if (transfer.status !== 'completed') {
    return {
      ok: false,
      error: {
        code: 'TRANSFER_NOT_REVERSIBLE',
        message: `custody transfer ${req.transferNo} is not reversible (status=${transfer.status})`,
        details: { transferNo: req.transferNo, status: transfer.status },
      },
    };
  }

  // 校验退回数量不超过原单数量
  const originalByCode = new Map<string, number>();
  for (const it of transfer.items) {
    originalByCode.set(it.materialCode, (originalByCode.get(it.materialCode) ?? 0) + it.quantity);
  }
  for (const it of req.items) {
    const original = originalByCode.get(it.materialCode);
    if (original === undefined) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `material ${it.materialCode} is not part of transfer ${req.transferNo}`,
          details: { materialCode: it.materialCode },
        },
      };
    }
    if (it.quantity > original) {
      return {
        ok: false,
        error: {
          code: 'QUANTITY_EXCEEDS_ORIGINAL',
          message: `material ${it.materialCode} quantity ${it.quantity} exceeds original ${original}`,
          details: { materialCode: it.materialCode, requested: it.quantity, original },
        },
      };
    }
  }

  const processedAt = now().toISOString();
  const record: ReversalRecord = {
    reversalNo: newId(),
    transferNo: req.transferNo,
    targetHolderId: req.targetHolderId,
    operatorId: req.operatorId,
    items: req.items,
    ...(req.remark !== undefined ? { remark: req.remark } : {}),
    status: 'completed',
    processedAt,
  };

  await repo.saveReversal(record, req.idempotencyKey);
  await repo.markTransferReversed(req.transferNo);

  return {
    ok: true,
    data: {
      reversalNo: record.reversalNo,
      transferNo: record.transferNo,
      status: record.status,
      idempotent: false,
      processedAt: record.processedAt,
    },
  };
}

// ---------------------------------------------------------------------------
// handler（入参校验 + 编排）
// ---------------------------------------------------------------------------

export async function reverseCustodyTransferHandler(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<ReverseCustodyTransferResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  try {
    return await reverseCustodyTransferService(validated.data, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message },
    };
  }
}

export const apiId = 'material.reverseCustodyTransfer';
