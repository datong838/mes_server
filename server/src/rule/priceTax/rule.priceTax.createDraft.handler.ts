import { randomUUID } from 'node:crypto';

/** 价格税则草稿创建入参（冻结契约字段） */
export interface CreatePriceTaxDraftRequest {
  /** 税则编码，必填，1-64 字符 */
  taxCode: string;
  /** 税则名称，必填，1-128 字符 */
  taxName: string;
  /** 税率（百分比），必填，0-100 */
  taxRate: number;
  /** 适用国家/地区代码，可选，ISO 3166-1 alpha-2 */
  countryCode?: string;
  /** 生效日期，可选，ISO 日期字符串 */
  effectiveDate?: string;
  /** 备注，可选，最长 512 字符 */
  remark?: string;
  /** 幂等键，必填 */
  idempotencyKey: string;
}

/** 价格税则草稿 */
export interface PriceTaxDraft {
  id: string;
  taxCode: string;
  taxName: string;
  taxRate: number;
  countryCode: string | null;
  effectiveDate: string | null;
  remark: string | null;
  status: 'DRAFT';
  createdAt: string;
}

export interface CreatePriceTaxDraftResponse {
  draft: PriceTaxDraft;
  /** 是否为幂等重放命中 */
  replayed: boolean;
}

export type RuleErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_TAX_CODE'
  | 'INTERNAL_ERROR';

export interface RuleError {
  code: RuleErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type RuleResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: RuleError };

/** 泛型化类型守卫，避免收窄失败 */
export function isRuleError<T>(v: T | RuleError): v is RuleError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

/** 数据访问层接口（repo） */
export interface PriceTaxDraftRepo {
  findByIdempotencyKey(key: string): Promise<PriceTaxDraft | null>;
  findByTaxCode(taxCode: string): Promise<PriceTaxDraft | null>;
  insert(draft: PriceTaxDraft): Promise<void>;
}

/** 内存实现，供测试与本地运行使用 */
export class InMemoryPriceTaxDraftRepo implements PriceTaxDraftRepo {
  private readonly byIdempotency = new Map<string, PriceTaxDraft>();
  private readonly byTaxCode = new Map<string, PriceTaxDraft>();

  async findByIdempotencyKey(key: string): Promise<PriceTaxDraft | null> {
    return this.byIdempotency.get(key) ?? null;
  }

  async findByTaxCode(taxCode: string): Promise<PriceTaxDraft | null> {
    return this.byTaxCode.get(taxCode) ?? null;
  }

  async insert(draft: PriceTaxDraft): Promise<void> {
    this.byTaxCode.set(draft.taxCode, draft);
  }

  bindIdempotency(key: string, draft: PriceTaxDraft): void {
    this.byIdempotency.set(key, draft);
  }
}

export interface HandlerDeps {
  repo: PriceTaxDraftRepo;
  newId?: () => string;
  now?: () => Date;
}

const TAX_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function invalid(message: string, details?: Record<string, unknown>): RuleResult<CreatePriceTaxDraftResponse> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

/** 运行时入参校验，不改变静态类型 */
export function validateRequest(input: unknown): RuleResult<CreatePriceTaxDraftRequest> {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  const taxCode = raw.taxCode;
  if (typeof taxCode !== 'string' || !TAX_CODE_RE.test(taxCode)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'taxCode must match ^[A-Za-z0-9_-]{1,64}$', details: { field: 'taxCode' } } };
  }

  const taxName = raw.taxName;
  if (typeof taxName !== 'string' || taxName.trim().length < 1 || taxName.length > 128) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'taxName must be 1-128 characters', details: { field: 'taxName' } } };
  }

  const taxRate = raw.taxRate;
  if (typeof taxRate !== 'number' || !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'taxRate must be a number in [0,100]', details: { field: 'taxRate' } } };
  }

  const idempotencyKey = raw.idempotencyKey;
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length < 1 || idempotencyKey.length > 128) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be 1-128 characters', details: { field: 'idempotencyKey' } } };
  }

  let countryCode: string | undefined;
  if (raw.countryCode !== undefined && raw.countryCode !== null) {
    if (typeof raw.countryCode !== 'string' || !COUNTRY_RE.test(raw.countryCode)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'countryCode must be ISO 3166-1 alpha-2', details: { field: 'countryCode' } } };
    }
    countryCode = raw.countryCode;
  }

  let effectiveDate: string | undefined;
  if (raw.effectiveDate !== undefined && raw.effectiveDate !== null) {
    if (typeof raw.effectiveDate !== 'string' || !DATE_RE.test(raw.effectiveDate)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'effectiveDate must be YYYY-MM-DD', details: { field: 'effectiveDate' } } };
    }
    effectiveDate = raw.effectiveDate;
  }

  let remark: string | undefined;
  if (raw.remark !== undefined && raw.remark !== null) {
    if (typeof raw.remark !== 'string' || raw.remark.length > 512) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark must be at most 512 characters', details: { field: 'remark' } } };
    }
    remark = raw.remark;
  }

  return {
    ok: true,
    value: {
      taxCode,
      taxName,
      taxRate,
      countryCode,
      effectiveDate,
      remark,
      idempotencyKey,
    },
  };
}

/** service + handler 编排 */
export async function createPriceTaxDraft(
  input: unknown,
  deps: HandlerDeps,
): Promise<RuleResult<CreatePriceTaxDraftResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  try {
    const existingByKey = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existingByKey !== null) {
      return { ok: true, value: { draft: existingByKey, replayed: true } };
    }

    const existingByCode = await deps.repo.findByTaxCode(req.taxCode);
    if (existingByCode !== null) {
      return {
        ok: false,
        error: {
          code: 'DUPLICATE_TAX_CODE',
          message: `taxCode ${req.taxCode} already exists`,
          details: { taxCode: req.taxCode },
        },
      };
    }

    const draft: PriceTaxDraft = {
      id: newId(),
      taxCode: req.taxCode,
      taxName: req.taxName,
      taxRate: req.taxRate,
      countryCode: req.countryCode ?? null,
      effectiveDate: req.effectiveDate ?? null,
      remark: req.remark ?? null,
      status: 'DRAFT',
      createdAt: now().toISOString(),
    };

    await deps.repo.insert(draft);
    if (deps.repo instanceof InMemoryPriceTaxDraftRepo) {
      deps.repo.bindIdempotency(req.idempotencyKey, draft);
    }

    return { ok: true, value: { draft, replayed: false } };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}
