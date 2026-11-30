import { randomUUID } from 'node:crypto';

/**
 * rule.interestCommission.reviseDraft
 *
 * 修订（revise）一张已存在的利息佣金规则草稿。
 * 分层：handler（入参校验 + 编排） -> service（业务规则） -> repo（数据访问）。
 * 本文件内合并三层，但保持明确的输入校验与错误码。
 */

export type ResultKind = 'revised' | 'noop';

export interface ReviseDraftRequest {
  /** 目标草稿 id */
  draftId: string;
  /** 幂等键，重复提交同一 key 返回首次回执 */
  idempotencyKey: string;
  /** 期望版本号（乐观锁） */
  expectedVersion: number;
  /** 修订后的规则内容 */
  patch: InterestCommissionRulePatch;
  /** 操作人 */
  operator?: string;
}

export interface InterestCommissionRulePatch {
  name?: string;
  /** 计息方式 */
  accrualMethod?: 'simple' | 'compound';
  /** 年化利率，万分比整数（如 350 = 3.5%） */
  annualRateBp?: number;
  /** 计息周期 */
  period?: 'daily' | 'monthly' | 'quarterly' | 'yearly';
  /** 生效日 ISO 日期 */
  effectiveFrom?: string;
  /** 失效日 ISO 日期，可为 null 表示长期 */
  effectiveTo?: string | null;
  /** 备注 */
  remark?: string;
}

export interface InterestCommissionDraftRecord {
  draftId: string;
  version: number;
  status: 'draft' | 'published' | 'archived';
  rule: Required<Omit<InterestCommissionRulePatch, 'effectiveTo' | 'remark'>> & {
    effectiveTo: string | null;
    remark: string;
  };
  updatedAt: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'DRAFT_NOT_EDITABLE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/** 泛型类型守卫：入参必须泛型化，避免收窄失败 */
export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface DraftRepo {
  findById(draftId: string): Promise<InterestCommissionDraftRecord | null>;
  save(record: InterestCommissionDraftRecord): Promise<void>;
}

export interface IdempotencyRepo {
  get(key: string): Promise<ReviseDraftResponse | null>;
  put(key: string, response: ReviseDraftResponse): Promise<void>;
}

export function createInMemoryDraftRepo(
  seed: InterestCommissionDraftRecord[] = [],
): DraftRepo {
  const store = new Map<string, InterestCommissionDraftRecord>();
  for (const rec of seed) {
    store.set(rec.draftId, { ...rec, rule: { ...rec.rule } });
  }
  return {
    async findById(draftId: string): Promise<InterestCommissionDraftRecord | null> {
      const found = store.get(draftId);
      return found ? { ...found, rule: { ...found.rule } } : null;
    },
    async save(record: InterestCommissionDraftRecord): Promise<void> {
      store.set(record.draftId, { ...record, rule: { ...record.rule } });
    },
  };
}

export function createInMemoryIdempotencyRepo(): IdempotencyRepo {
  const store = new Map<string, ReviseDraftResponse>();
  return {
    async get(key: string): Promise<ReviseDraftResponse | null> {
      return store.get(key) ?? null;
    },
    async put(key: string, response: ReviseDraftResponse): Promise<void> {
      store.set(key, response);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 依赖注入                                                            */
/* ------------------------------------------------------------------ */

export interface HandlerDeps {
  draftRepo: DraftRepo;
  idempotencyRepo: IdempotencyRepo;
  newId?: () => string;
  now?: () => Date;
}

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

const ACCRUAL_METHODS: ReadonlyArray<InterestCommissionRulePatch['accrualMethod']> = [
  'simple',
  'compound',
];
const PERIODS: ReadonlyArray<InterestCommissionRulePatch['period']> = [
  'daily',
  'monthly',
  'quarterly',
  'yearly',
];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isIsoDate(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0) return false;
  const t = Date.parse(v);
  return Number.isFinite(t);
}

function validatePatch(patch: unknown): HandlerError | null {
  if (patch == null || typeof patch !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'patch 必须是对象' };
  }
  const p = patch as InterestCommissionRulePatch;
  if (p.name !== undefined && !isNonEmptyString(p.name)) {
    return { code: 'INVALID_ARGUMENT', message: 'patch.name 必须是非空字符串' };
  }
  if (p.accrualMethod !== undefined && !ACCRUAL_METHODS.includes(p.accrualMethod)) {
    return { code: 'INVALID_ARGUMENT', message: 'patch.accrualMethod 非法' };
  }
  if (p.period !== undefined && !PERIODS.includes(p.period)) {
    return { code: 'INVALID_ARGUMENT', message: 'patch.period 非法' };
  }
  if (p.annualRateBp !== undefined) {
    if (
      typeof p.annualRateBp !== 'number' ||
      !Number.isInteger(p.annualRateBp) ||
      p.annualRateBp < 0 ||
      p.annualRateBp > 100000
    ) {
      return {
        code: 'INVALID_ARGUMENT',
        message: 'patch.annualRateBp 必须是 0..100000 的整数（万分比）',
      };
    }
  }
  if (p.effectiveFrom !== undefined && !isIsoDate(p.effectiveFrom)) {
    return { code: 'INVALID_ARGUMENT', message: 'patch.effectiveFrom 必须是合法日期' };
  }
  if (p.effectiveTo !== undefined && p.effectiveTo !== null && !isIsoDate(p.effectiveTo)) {
    return { code: 'INVALID_ARGUMENT', message: 'patch.effectiveTo 必须是合法日期或 null' };
  }
  if (p.remark !== undefined && typeof p.remark !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'patch.remark 必须是字符串' };
  }
  return null;
}

function validateRequest(req: unknown): HandlerError | null {
  if (req == null || typeof req !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: '请求体必须是对象' };
  }
  const r = req as ReviseDraftRequest;
  if (!isNonEmptyString(r.draftId)) {
    return { code: 'INVALID_ARGUMENT', message: 'draftId 必须是非空字符串' };
  }
  if (!isNonEmptyString(r.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey 必须是非空字符串' };
  }
  if (
    typeof r.expectedVersion !== 'number' ||
    !Number.isInteger(r.expectedVersion) ||
    r.expectedVersion < 1
  ) {
    return { code: 'INVALID_ARGUMENT', message: 'expectedVersion 必须是 >=1 的整数' };
  }
  if (r.operator !== undefined && typeof r.operator !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'operator 必须是字符串' };
  }
  const patchErr = validatePatch(r.patch);
  if (patchErr) return patchErr;
  return null;
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

function applyPatch(
  base: InterestCommissionDraftRecord['rule'],
  patch: InterestCommissionRulePatch,
): InterestCommissionDraftRecord['rule'] {
  const next: InterestCommissionDraftRecord['rule'] = { ...base };
  if (patch.name !== undefined) next.name = patch.name;
  if (patch.accrualMethod !== undefined) next.accrualMethod = patch.accrualMethod;
  if (patch.annualRateBp !== undefined) next.annualRateBp = patch.annualRateBp;
  if (patch.period !== undefined) next.period = patch.period;
  if (patch.effectiveFrom !== undefined) next.effectiveFrom = patch.effectiveFrom;
  if (patch.effectiveTo !== undefined) next.effectiveTo = patch.effectiveTo;
  if (patch.remark !== undefined) next.remark = patch.remark;
  return next;
}

function rulesEqual(
  a: InterestCommissionDraftRecord['rule'],
  b: InterestCommissionDraftRecord['rule'],
): boolean {
  return (
    a.name === b.name &&
    a.accrualMethod === b.accrualMethod &&
    a.annualRateBp === b.annualRateBp &&
    a.period === b.period &&
    a.effectiveFrom === b.effectiveFrom &&
    a.effectiveTo === b.effectiveTo &&
    a.remark === b.remark
  );
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

export async function handler(
  req: ReviseDraftRequest,
  deps: HandlerDeps,
): Promise<HandlerResult<ReviseDraftResponse>> {
  const invalid = validateRequest(req);
  if (invalid) {
    return { ok: false, error: invalid };
  }

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  try {
    // 幂等：同一 key 直接返回首次回执
    const cached = await deps.idempotencyRepo.get(req.idempotencyKey);
    if (cached) {
      if (cached.draftId !== req.draftId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey 已用于其他草稿',
            details: { draftId: cached.draftId },
          },
        };
      }
      return { ok: true, data: cached };
    }

    const record = await deps.draftRepo.findById(req.draftId);
    if (!record) {
      return {
        ok: false,
        error: {
          code: 'DRAFT_NOT_FOUND',
          message: '草稿不存在',
          details: { draftId: req.draftId },
        },
      };
    }

    if (record.status !== 'draft') {
      return {
        ok: false,
        error: {
          code: 'DRAFT_NOT_EDITABLE',
          message: '仅草稿状态可修订',
          details: { status: record.status },
        },
      };
    }

    if (record.version !== req.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: '版本冲突，请刷新后重试',
          details: { expected: req.expectedVersion, actual: record.version },
        },
      };
    }

    const nextRule = applyPatch(record.rule, req.patch);
    const unchanged = rulesEqual(record.rule, nextRule);
    const updatedAt = now().toISOString();
    const nextVersion = unchanged ? record.version : record.version + 1;

    if (!unchanged) {
      await deps.draftRepo.save({
        ...record,
        rule: nextRule,
        version: nextVersion,
        updatedAt,
      });
    }

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: req.idempotencyKey,
      resultKind: unchanged ? 'noop' : 'revised',
      draftId: record.draftId,
      version: nextVersion,
      updatedAt,
    };

    await deps.idempotencyRepo.put(req.idempotencyKey, response);
    return { ok: true, data: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : '未知错误';
    return {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message },
    };
  }
}

export default handler;
