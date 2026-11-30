import { randomUUID } from 'node:crypto';

/**
 * API: quality.exemptionBasis.allowance
 * Module: M-quality / domain: quality
 *
 * 计算/登记某豁免依据（exemption basis）的可用额度（allowance）。
 * 分层：handler（入参校验 + 编排） -> service（业务计算） -> repo（幂等存储）。
 * 错误码：
 *   INVALID_ARGUMENT   入参非法
 *   NOT_FOUND          豁免依据不存在
 *   CONFLICT           幂等键冲突（同键不同载荷）
 *   INTERNAL           未预期错误
 */

export type ResultKind = 'allowance';

export interface AllowanceRequest {
  /** 豁免依据 ID */
  exemptionBasisId: string;
  /** 申请额度（正数，单位由 basis 定义） */
  requestedAmount: number;
  /** 幂等键，客户端生成 */
  idempotencyKey: string;
  /** 可选：操作人 */
  operatorId?: string;
}

export interface AllowanceResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  exemptionBasisId: string;
  /** 依据上限 */
  limitAmount: number;
  /** 已占用额度 */
  usedAmount: number;
  /** 本次批准额度 */
  grantedAmount: number;
  /** 批准后剩余可用额度 */
  remainingAmount: number;
  /** 是否被截断（申请 > 可用） */
  truncated: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface ExemptionBasisRecord {
  id: string;
  limitAmount: number;
  usedAmount: number;
}

export interface AllowanceReceipt {
  receiptId: string;
  idempotencyKey: string;
  payloadHash: string;
  response: AllowanceResponse;
}

export interface AllowanceRepo {
  findBasis(id: string): Promise<ExemptionBasisRecord | undefined>;
  findReceipt(idempotencyKey: string): Promise<AllowanceReceipt | undefined>;
  saveReceipt(receipt: AllowanceReceipt): Promise<void>;
  applyUsage(id: string, grantedAmount: number): Promise<void>;
}

/** 内存实现，便于测试与本地运行；生产可替换为 DB 实现。 */
export class InMemoryAllowanceRepo implements AllowanceRepo {
  private readonly bases = new Map<string, ExemptionBasisRecord>();
  private readonly receipts = new Map<string, AllowanceReceipt>();

  constructor(seed: ExemptionBasisRecord[] = []) {
    for (const b of seed) {
      this.bases.set(b.id, { ...b });
    }
  }

  async findBasis(id: string): Promise<ExemptionBasisRecord | undefined> {
    const found = this.bases.get(id);
    return found ? { ...found } : undefined;
  }

  async findReceipt(idempotencyKey: string): Promise<AllowanceReceipt | undefined> {
    return this.receipts.get(idempotencyKey);
  }

  async saveReceipt(receipt: AllowanceReceipt): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, receipt);
  }

  async applyUsage(id: string, grantedAmount: number): Promise<void> {
    const found = this.bases.get(id);
    if (!found) return;
    found.usedAmount = round2(found.usedAmount + grantedAmount);
  }
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function stableHash(input: string): string {
  // FNV-1a 32bit，足够做幂等载荷指纹
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function payloadHashOf(req: AllowanceRequest): string {
  return stableHash(
    JSON.stringify([req.exemptionBasisId, req.requestedAmount, req.operatorId ?? '']),
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPositiveFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

export class AllowanceService {
  constructor(private readonly repo: AllowanceRepo) {}

  async execute(req: AllowanceRequest): Promise<HandlerResult<AllowanceResponse>> {
    const payloadHash = payloadHashOf(req);

    // 幂等：先查回执
    const existing = await this.repo.findReceipt(req.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'idempotencyKey 已被不同载荷使用',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, data: existing.response };
    }

    const basis = await this.repo.findBasis(req.exemptionBasisId);
    if (!basis) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: '豁免依据不存在',
          details: { exemptionBasisId: req.exemptionBasisId },
        },
      };
    }

    const available = round2(Math.max(0, basis.limitAmount - basis.usedAmount));
    const grantedAmount = round2(Math.min(req.requestedAmount, available));
    const remainingAmount = round2(available - grantedAmount);
    const truncated = grantedAmount < req.requestedAmount;

    const response: AllowanceResponse = {
      receiptId: randomUUID(),
      idempotencyKey: req.idempotencyKey,
      resultKind: 'allowance',
      exemptionBasisId: basis.id,
      limitAmount: basis.limitAmount,
      usedAmount: basis.usedAmount,
      grantedAmount,
      remainingAmount,
      truncated,
    };

    await this.repo.applyUsage(basis.id, grantedAmount);
    await this.repo.saveReceipt({
      receiptId: response.receiptId,
      idempotencyKey: req.idempotencyKey,
      payloadHash,
      response,
    });

    return { ok: true, data: response };
  }
}

/* ------------------------------------------------------------------ */
/* handler 层                                                          */
/* ------------------------------------------------------------------ */

export interface HandlerDeps {
  repo?: AllowanceRepo;
}

export function createAllowanceHandler(
  deps: HandlerDeps = {},
): (req: unknown) => Promise<HandlerResult<AllowanceResponse>> {
  const repo = deps.repo ?? new InMemoryAllowanceRepo();
  const service = new AllowanceService(repo);

  return async function handler(req: unknown): Promise<HandlerResult<AllowanceResponse>> {
    // 入参校验
    if (typeof req !== 'object' || req === null || Array.isArray(req)) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: '请求体必须是对象' },
      };
    }
    const r = req as Record<string, unknown>;

    if (!isNonEmptyString(r['exemptionBasisId'])) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'exemptionBasisId 必须为非空字符串',
          details: { field: 'exemptionBasisId' },
        },
      };
    }
    if (!isPositiveFiniteNumber(r['requestedAmount'])) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'requestedAmount 必须为大于 0 的有限数字',
          details: { field: 'requestedAmount' },
        },
      };
    }
    if (!isNonEmptyString(r['idempotencyKey'])) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'idempotencyKey 必须为非空字符串',
          details: { field: 'idempotencyKey' },
        },
      };
    }
    if (r['operatorId'] !== undefined && !isNonEmptyString(r['operatorId'])) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'operatorId 若提供必须为非空字符串',
          details: { field: 'operatorId' },
        },
      };
    }

    const parsed: AllowanceRequest = {
      exemptionBasisId: r['exemptionBasisId'],
      requestedAmount: r['requestedAmount'],
      idempotencyKey: r['idempotencyKey'],
      ...(r['operatorId'] !== undefined ? { operatorId: r['operatorId'] } : {}),
    };

    try {
      return await service.execute(parsed);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: err instanceof Error ? err.message : '未知错误',
        },
      };
    }
  };
}

/** 默认导出：无状态默认实例（内存 repo）。 */
export const handler = createAllowanceHandler();
