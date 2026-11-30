import { createHash } from 'node:crypto';

/**
 * quote.syncProcessSalesPrices
 *
 * 将工序销售价（process sales prices）从上游/暂存数据同步到报价域。
 * 分层：handler（校验 + 编排） / service（业务） / repo（数据访问）。
 * 由于本卡只允许写 handler 与 test 两个文件，三层以内部类/函数形式合并于本文件，
 * 但职责边界清晰、错误码明确。
 */

// ---------------------------------------------------------------------------
// 错误码
// ---------------------------------------------------------------------------
export const QuoteSyncErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  UNAUTHORIZED: 'UNAUTHORIZED',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  INTERNAL: 'INTERNAL',
} as const;

export type QuoteSyncErrorCode =
  (typeof QuoteSyncErrorCode)[keyof typeof QuoteSyncErrorCode];

export class QuoteSyncError extends Error {
  public readonly code: QuoteSyncErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: QuoteSyncErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'QuoteSyncError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// 契约类型（依据冻结表结构 / 上游约定）
// ---------------------------------------------------------------------------
export interface ProcessSalesPriceItem {
  /** 工序编码 */
  processCode: string;
  /** 销售价（最小货币单位，整数） */
  salesPrice: number;
  /** 币种，ISO 4217，默认 CNY */
  currency?: string;
  /** 生效日期 ISO8601（YYYY-MM-DD） */
  effectiveDate: string;
}

export interface SyncProcessSalesPricesRequest {
  /** 幂等键，必填 */
  requestId: string;
  /** 租户 */
  tenantId: string;
  /** 操作人 */
  operatorId: string;
  /** 来源批次号（上游 staging 批次） */
  sourceBatchNo: string;
  /** 待同步条目 */
  items: ProcessSalesPriceItem[];
}

export interface SyncProcessSalesPricesResultItem {
  processCode: string;
  status: 'inserted' | 'updated' | 'unchanged';
  salesPrice: number;
  currency: string;
  effectiveDate: string;
}

export interface SyncProcessSalesPricesResponse {
  requestId: string;
  tenantId: string;
  sourceBatchNo: string;
  total: number;
  inserted: number;
  updated: number;
  unchanged: number;
  items: SyncProcessSalesPricesResultItem[];
  /** 幂等重放标记 */
  replayed: boolean;
}

// ---------------------------------------------------------------------------
// 上下文（鉴权 / 时钟 / 日志）
// ---------------------------------------------------------------------------
export interface HandlerContext {
  principal?: {
    tenantId: string;
    userId: string;
    permissions: string[];
  };
  now?: () => Date;
  logger?: { info: (msg: string, meta?: unknown) => void };
}

const REQUIRED_PERMISSION = 'quote:processSalesPrice:sync';

// ---------------------------------------------------------------------------
// Repo 层：数据访问（内存实现，接口与冻结表结构对齐）
// ---------------------------------------------------------------------------
export interface ProcessSalesPriceRow {
  tenantId: string;
  processCode: string;
  salesPrice: number;
  currency: string;
  effectiveDate: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  requestId: string;
  tenantId: string;
  requestHash: string;
  response: SyncProcessSalesPricesResponse;
  createdAt: string;
}

export interface QuoteSyncRepo {
  findPrice(
    tenantId: string,
    processCode: string,
  ): Promise<ProcessSalesPriceRow | undefined>;
  upsertPrice(row: ProcessSalesPriceRow): Promise<void>;
  getIdempotency(
    tenantId: string,
    requestId: string,
  ): Promise<IdempotencyRecord | undefined>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryQuoteSyncRepo implements QuoteSyncRepo {
  private readonly prices = new Map<string, ProcessSalesPriceRow>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  private priceKey(tenantId: string, processCode: string): string {
    return `${tenantId}::${processCode}`;
  }

  private idemKey(tenantId: string, requestId: string): string {
    return `${tenantId}::${requestId}`;
  }

  async findPrice(
    tenantId: string,
    processCode: string,
  ): Promise<ProcessSalesPriceRow | undefined> {
    return this.prices.get(this.priceKey(tenantId, processCode));
  }

  async upsertPrice(row: ProcessSalesPriceRow): Promise<void> {
    this.prices.set(this.priceKey(row.tenantId, row.processCode), { ...row });
  }

  async getIdempotency(
    tenantId: string,
    requestId: string,
  ): Promise<IdempotencyRecord | undefined> {
    return this.idempotency.get(this.idemKey(tenantId, requestId));
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(this.idemKey(record.tenantId, record.requestId), {
      ...record,
      response: { ...record.response, items: [...record.response.items] },
    });
  }
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const PROCESS_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;

function assertNonEmptyString(
  value: unknown,
  field: string,
  maxLen = 128,
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new QuoteSyncError(
      QuoteSyncErrorCode.INVALID_ARGUMENT,
      `字段 ${field} 必须为非空字符串`,
      { field },
    );
  }
  if (value.length > maxLen) {
    throw new QuoteSyncError(
      QuoteSyncErrorCode.INVALID_ARGUMENT,
      `字段 ${field} 长度超过 ${maxLen}`,
      { field, maxLen },
    );
  }
  return value;
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === value;
}

export function validateRequest(
  raw: unknown,
): SyncProcessSalesPricesRequest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new QuoteSyncError(
      QuoteSyncErrorCode.INVALID_ARGUMENT,
      '请求体必须为对象',
    );
  }
  const req = raw as Record<string, unknown>;

  const requestId = assertNonEmptyString(req.requestId, 'requestId', 64);
  const tenantId = assertNonEmptyString(req.tenantId, 'tenantId', 64);
  const operatorId = assertNonEmptyString(req.operatorId, 'operatorId', 64);
  const sourceBatchNo = assertNonEmptyString(
    req.sourceBatchNo,
    'sourceBatchNo',
    64,
  );

  if (!Array.isArray(req.items)) {
    throw new QuoteSyncError(
      QuoteSyncErrorCode.INVALID_ARGUMENT,
      '字段 items 必须为数组',
      { field: 'items' },
    );
  }
  if (req.items.length === 0) {
    throw new QuoteSyncError(
      QuoteSyncErrorCode.INVALID_ARGUMENT,
      '字段 items 不能为空数组',
      { field: 'items' },
    );
  }
  if (req.items.length > 1000) {
    throw new QuoteSyncError(
      QuoteSyncErrorCode.INVALID_ARGUMENT,
      '字段 items 单次最多 1000 条',
      { field: 'items', max: 1000 },
    );
  }

  const seen = new Set<string>();
  const items: ProcessSalesPriceItem[] = req.items.map((rawItem, idx) => {
    if (
      typeof rawItem !== 'object' ||
      rawItem === null ||
      Array.isArray(rawItem)
    ) {
      throw new QuoteSyncError(
        QuoteSyncErrorCode.INVALID_ARGUMENT,
        `items[${idx}] 必须为对象`,
        { index: idx },
      );
    }
    const it = rawItem as Record<string, unknown>;
    const processCode = assertNonEmptyString(
      it.processCode,
      `items[${idx}].processCode`,
      64,
    );
    if (!PROCESS_CODE_RE.test(processCode)) {
      throw new QuoteSyncError(
        QuoteSyncErrorCode.INVALID_ARGUMENT,
        `items[${idx}].processCode 格式非法`,
        { index: idx, processCode },
      );
    }
    if (seen.has(processCode)) {
      throw new QuoteSyncError(
        QuoteSyncErrorCode.INVALID_ARGUMENT,
        `items 中 processCode 重复: ${processCode}`,
        { index: idx, processCode },
      );
    }
    seen.add(processCode);

    if (
      typeof it.salesPrice !== 'number' ||
      !Number.isInteger(it.salesPrice) ||
      it.salesPrice < 0
    ) {
      throw new QuoteSyncError(
        QuoteSyncErrorCode.INVALID_ARGUMENT,
        `items[${idx}].salesPrice 必须为非负整数（最小货币单位）`,
        { index: idx },
      );
    }

    let currency = 'CNY';
    if (it.currency !== undefined) {
      if (typeof it.currency !== 'string' || !CURRENCY_RE.test(it.currency)) {
        throw new QuoteSyncError(
          QuoteSyncErrorCode.INVALID_ARGUMENT,
          `items[${idx}].currency 必须为 3 位大写字母`,
          { index: idx },
        );
      }
      currency = it.currency;
    }

    const effectiveDate = assertNonEmptyString(
      it.effectiveDate,
      `items[${idx}].effectiveDate`,
      10,
    );
    if (!isValidIsoDate(effectiveDate)) {
      throw new QuoteSyncError(
        QuoteSyncErrorCode.INVALID_ARGUMENT,
        `items[${idx}].effectiveDate 必须为合法 YYYY-MM-DD`,
        { index: idx, effectiveDate },
      );
    }

    return { processCode, salesPrice: it.salesPrice, currency, effectiveDate };
  });

  return { requestId, tenantId, operatorId, sourceBatchNo, items };
}

// ---------------------------------------------------------------------------
// Service 层：业务编排
// ---------------------------------------------------------------------------
function hashRequest(req: SyncProcessSalesPricesRequest): string {
  const canonical = JSON.stringify({
    tenantId: req.tenantId,
    operatorId: req.operatorId,
    sourceBatchNo: req.sourceBatchNo,
    items: [...req.items]
      .map((i) => ({
        processCode: i.processCode,
        salesPrice: i.salesPrice,
        currency: i.currency ?? 'CNY',
        effectiveDate: i.effectiveDate,
      }))
      .sort((a, b) => a.processCode.localeCompare(b.processCode)),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export class SyncProcessSalesPricesService {
  constructor(
    private readonly repo: QuoteSyncRepo,
    private readonly now: () => Date,
  ) {}

  async execute(
    req: SyncProcessSalesPricesRequest,
  ): Promise<SyncProcessSalesPricesResponse> {
    const requestHash = hashRequest(req);

    const existing = await this.repo.getIdempotency(
      req.tenantId,
      req.requestId,
    );
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new QuoteSyncError(
          QuoteSyncErrorCode.CONFLICT,
          '相同 requestId 但请求内容不一致',
          { requestId: req.requestId },
        );
      }
      return { ...existing.response, replayed: true };
    }

    const nowIso = this.now().toISOString();
    const resultItems: SyncProcessSalesPricesResultItem[] = [];
    let inserted = 0;
    let updated = 0;
    let unchanged = 0;

    for (const item of req.items) {
      const currency = item.currency ?? 'CNY';
      const prev = await this.repo.findPrice(req.tenantId, item.processCode);

      let status: SyncProcessSalesPricesResultItem['status'];
      if (!prev) {
        status = 'inserted';
        inserted += 1;
      } else if (
        prev.salesPrice === item.salesPrice &&
        prev.currency === currency &&
        prev.effectiveDate === item.effectiveDate
      ) {
        status = 'unchanged';
        unchanged += 1;
      } else {
        status = 'updated';
        updated += 1;
      }

      if (status !== 'unchanged') {
        await this.repo.upsertPrice({
          tenantId: req.tenantId,
          processCode: item.processCode,
          salesPrice: item.salesPrice,
          currency,
          effectiveDate: item.effectiveDate,
          updatedAt: nowIso,
        });
      }

      resultItems.push({
        processCode: item.processCode,
        status,
        salesPrice: item.salesPrice,
        currency,
        effectiveDate: item.effectiveDate,
      });
    }

    const response: SyncProcessSalesPricesResponse = {
      requestId: req.requestId,
      tenantId: req.tenantId,
      sourceBatchNo: req.sourceBatchNo,
      total: req.items.length,
      inserted,
      updated,
      unchanged,
      items: resultItems,
      replayed: false,
    };

    await this.repo.saveIdempotency({
      requestId: req.requestId,
      tenantId: req.tenantId,
      requestHash,
      response,
      createdAt: nowIso,
    });

    return response;
  }
}

// ---------------------------------------------------------------------------
// Handler 层：鉴权 + 校验 + 编排 + 错误映射
// ---------------------------------------------------------------------------
export interface HandlerDeps {
  repo?: QuoteSyncRepo;
}

export function createSyncProcessSalesPricesHandler(deps: HandlerDeps = {}) {
  const repo = deps.repo ?? new InMemoryQuoteSyncRepo();

  return async function syncProcessSalesPrices(
    raw: unknown,
    ctx: HandlerContext = {},
  ): Promise<SyncProcessSalesPricesResponse> {
    const now = ctx.now ?? (() => new Date());

    const principal = ctx.principal;
    if (!principal) {
      throw new QuoteSyncError(
        QuoteSyncErrorCode.UNAUTHORIZED,
        '缺少调用主体',
      );
    }
    if (!principal.permissions.includes(REQUIRED_PERMISSION)) {
      throw new QuoteSyncError(
        QuoteSyncErrorCode.UNAUTHORIZED,
        `缺少权限 ${REQUIRED_PERMISSION}`,
        { required: REQUIRED_PERMISSION },
      );
    }

    const req = validateRequest(raw);

    if (req.tenantId !== principal.tenantId) {
      throw new QuoteSyncError(
        QuoteSyncErrorCode.UNAUTHORIZED,
        '租户与调用主体不一致',
        { tenantId: req.tenantId },
      );
    }

    const service = new SyncProcessSalesPricesService(repo, now);
    const result = await service.execute(req);

    ctx.logger?.info('quote.syncProcessSalesPrices done', {
      requestId: result.requestId,
      tenantId: result.tenantId,
      total: result.total,
      inserted: result.inserted,
      updated: result.updated,
      unchanged: result.unchanged,
      replayed: result.replayed,
    });

    return result;
  };
}

export const syncProcessSalesPricesHandler =
  createSyncProcessSalesPricesHandler();
