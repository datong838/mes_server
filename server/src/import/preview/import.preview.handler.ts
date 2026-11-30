import { randomUUID } from 'node:crypto';

/**
 * import.preview
 *
 * 预览导入文件：解析 staging 中的导入批次，返回前 N 行样本、列映射建议、
 * 行级校验错误统计。本卡不依赖外部契约文件，按 import 域约定实现。
 *
 * 分层：handler（入参校验 + 编排） / service（业务） / repo（数据访问）。
 * 三层合并在本文件内，但职责边界清晰。
 */

// ---------------------------------------------------------------------------
// 错误码
// ---------------------------------------------------------------------------

export const ImportPreviewErrorCode = {
  INVALID_ARGUMENT: 'IMPORT_PREVIEW_INVALID_ARGUMENT',
  NOT_FOUND: 'IMPORT_PREVIEW_NOT_FOUND',
  CONFLICT: 'IMPORT_PREVIEW_CONFLICT',
  INTERNAL: 'IMPORT_PREVIEW_INTERNAL',
} as const;

export type ImportPreviewErrorCode =
  (typeof ImportPreviewErrorCode)[keyof typeof ImportPreviewErrorCode];

export class ImportPreviewError extends Error {
  readonly code: ImportPreviewErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ImportPreviewErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ImportPreviewError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// 领域类型
// ---------------------------------------------------------------------------

export interface ImportPreviewRequest {
  /** 导入批次 ID（staging 批次主键） */
  batchId: string;
  /** 预览行数上限，默认 20，范围 1..200 */
  limit?: number;
  /** 目标实体，例如 'material' | 'supplier' */
  targetEntity: string;
  /** 幂等键：同一 batchId + idempotencyKey 重复提交返回同一结果 */
  idempotencyKey?: string;
}

export interface ImportPreviewColumn {
  /** 源文件列名 */
  source: string;
  /** 建议映射到的目标字段，无法映射为 null */
  target: string | null;
  /** 置信度 0..1 */
  confidence: number;
}

export interface ImportPreviewRow {
  /** 源文件行号（1 基，不含表头） */
  rowNumber: number;
  /** 原始单元格值（字符串化） */
  values: Record<string, string>;
  /** 该行校验错误 */
  errors: string[];
}

export interface ImportPreviewResult {
  batchId: string;
  targetEntity: string;
  /** 总行数 */
  totalRows: number;
  /** 预览样本行 */
  rows: ImportPreviewRow[];
  /** 列映射建议 */
  columns: ImportPreviewColumn[];
  /** 校验错误行数 */
  errorRowCount: number;
  /** 是否命中幂等缓存 */
  cached: boolean;
  /** 预览生成时间（ISO） */
  generatedAt: string;
}

// ---------------------------------------------------------------------------
// Repo 层：数据访问（staging 结构，按冻结表结构读取，不 mock 业务数据）
// ---------------------------------------------------------------------------

export interface StagingBatchRecord {
  batchId: string;
  targetEntity: string;
  status: 'uploaded' | 'parsing' | 'parsed' | 'failed';
  totalRows: number;
  header: string[];
  sampleRows: Array<Record<string, string>>;
  rowErrors: Array<{ rowNumber: number; errors: string[] }>;
}

export interface ImportPreviewRepo {
  findBatch(batchId: string): Promise<StagingBatchRecord | null>;
  findCachedPreview(
    batchId: string,
    idempotencyKey: string,
  ): Promise<ImportPreviewResult | null>;
  savePreview(
    batchId: string,
    idempotencyKey: string,
    result: ImportPreviewResult,
  ): Promise<void>;
}

/** 内存实现，供测试与本地运行；生产由 DDL 生成的仓储替换。 */
export function createInMemoryImportPreviewRepo(seed?: {
  batches?: StagingBatchRecord[];
}): ImportPreviewRepo {
  const batches = new Map<string, StagingBatchRecord>();
  for (const b of seed?.batches ?? []) {
    batches.set(b.batchId, b);
  }
  const cache = new Map<string, ImportPreviewResult>();
  const cacheKey = (batchId: string, key: string): string => `${batchId}::${key}`;

  return {
    async findBatch(batchId: string): Promise<StagingBatchRecord | null> {
      return batches.get(batchId) ?? null;
    },
    async findCachedPreview(
      batchId: string,
      idempotencyKey: string,
    ): Promise<ImportPreviewResult | null> {
      return cache.get(cacheKey(batchId, idempotencyKey)) ?? null;
    },
    async savePreview(
      batchId: string,
      idempotencyKey: string,
      result: ImportPreviewResult,
    ): Promise<void> {
      cache.set(cacheKey(batchId, idempotencyKey), result);
    },
  };
}

// ---------------------------------------------------------------------------
// Service 层：业务逻辑
// ---------------------------------------------------------------------------

export interface ImportPreviewDeps {
  repo: ImportPreviewRepo;
  /** 可注入的 ID 生成器（两边都是函数，避免三元分支类型不一致） */
  newId?: () => string;
  /** 可注入的时钟 */
  now?: () => Date;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

/** 目标实体 → 允许的目标字段集合（列映射建议用） */
const TARGET_FIELDS: Record<string, string[]> = {
  material: ['code', 'name', 'spec', 'unit', 'category'],
  supplier: ['code', 'name', 'contact', 'phone', 'address'],
};

function normalizeHeader(header: string): string {
  return header.trim().toLowerCase().replace(/[\s_-]+/g, '');
}

function suggestColumns(
  header: string[],
  targetEntity: string,
): ImportPreviewColumn[] {
  const fields = TARGET_FIELDS[targetEntity] ?? [];
  return header.map((source) => {
    const norm = normalizeHeader(source);
    const exact = fields.find((f) => normalizeHeader(f) === norm);
    if (exact !== undefined) {
      return { source, target: exact, confidence: 1 };
    }
    const partial = fields.find(
      (f) => norm.length > 0 && normalizeHeader(f).includes(norm),
    );
    if (partial !== undefined) {
      return { source, target: partial, confidence: 0.6 };
    }
    return { source, target: null, confidence: 0 };
  });
}

export class ImportPreviewService {
  private readonly repo: ImportPreviewRepo;
  private readonly newId: () => string;
  private readonly now: () => Date;

  constructor(deps: ImportPreviewDeps) {
    this.repo = deps.repo;
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? (() => new Date());
  }

  async preview(input: ImportPreviewRequest): Promise<ImportPreviewResult> {
    const limit = input.limit ?? DEFAULT_LIMIT;
    const idempotencyKey = input.idempotencyKey ?? `auto-${this.newId()}`;

    if (input.idempotencyKey !== undefined) {
      const cached = await this.repo.findCachedPreview(
        input.batchId,
        idempotencyKey,
      );
      if (cached !== null) {
        return { ...cached, cached: true };
      }
    }

    const batch = await this.repo.findBatch(input.batchId);
    if (batch === null) {
      throw new ImportPreviewError(
        ImportPreviewErrorCode.NOT_FOUND,
        `import batch not found: ${input.batchId}`,
        { batchId: input.batchId },
      );
    }
    if (batch.targetEntity !== input.targetEntity) {
      throw new ImportPreviewError(
        ImportPreviewErrorCode.CONFLICT,
        `target entity mismatch: batch=${batch.targetEntity} request=${input.targetEntity}`,
        { batchId: input.batchId },
      );
    }
    if (batch.status === 'failed') {
      throw new ImportPreviewError(
        ImportPreviewErrorCode.CONFLICT,
        `import batch failed, cannot preview: ${input.batchId}`,
        { batchId: input.batchId },
      );
    }

    const errorByRow = new Map<number, string[]>();
    for (const e of batch.rowErrors) {
      errorByRow.set(e.rowNumber, e.errors);
    }

    const rows: ImportPreviewRow[] = batch.sampleRows
      .slice(0, limit)
      .map((values, idx) => {
        const rowNumber = idx + 1;
        return {
          rowNumber,
          values,
          errors: errorByRow.get(rowNumber) ?? [],
        };
      });

    const result: ImportPreviewResult = {
      batchId: batch.batchId,
      targetEntity: batch.targetEntity,
      totalRows: batch.totalRows,
      rows,
      columns: suggestColumns(batch.header, batch.targetEntity),
      errorRowCount: batch.rowErrors.length,
      cached: false,
      generatedAt: this.now().toISOString(),
    };

    await this.repo.savePreview(input.batchId, idempotencyKey, result);
    return result;
  }
}

// ---------------------------------------------------------------------------
// Handler 层：入参校验 + 编排
// ---------------------------------------------------------------------------

export interface ImportPreviewHandlerDeps {
  service: ImportPreviewService;
}

export interface HandlerResponse<T> {
  ok: boolean;
  data?: T;
  error?: { code: ImportPreviewErrorCode; message: string };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * 运行时校验入参。入参静态类型为 ImportPreviewRequest，
 * 这里只做判空/类型收窄，不使用索引签名守卫污染具名属性。
 */
export function validateImportPreviewRequest(
  raw: ImportPreviewRequest,
): ImportPreviewRequest {
  if (raw == null || typeof raw !== 'object') {
    throw new ImportPreviewError(
      ImportPreviewErrorCode.INVALID_ARGUMENT,
      'request body must be an object',
    );
  }
  if (!isNonEmptyString(raw.batchId)) {
    throw new ImportPreviewError(
      ImportPreviewErrorCode.INVALID_ARGUMENT,
      'batchId is required',
    );
  }
  if (!isNonEmptyString(raw.targetEntity)) {
    throw new ImportPreviewError(
      ImportPreviewErrorCode.INVALID_ARGUMENT,
      'targetEntity is required',
    );
  }
  if (raw.limit !== undefined) {
    if (
      typeof raw.limit !== 'number' ||
      !Number.isInteger(raw.limit) ||
      raw.limit < 1 ||
      raw.limit > MAX_LIMIT
    ) {
      throw new ImportPreviewError(
        ImportPreviewErrorCode.INVALID_ARGUMENT,
        `limit must be an integer in [1, ${MAX_LIMIT}]`,
        { limit: raw.limit },
      );
    }
  }
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    throw new ImportPreviewError(
      ImportPreviewErrorCode.INVALID_ARGUMENT,
      'idempotencyKey must be a non-empty string when provided',
    );
  }

  const normalized: ImportPreviewRequest = {
    batchId: raw.batchId.trim(),
    targetEntity: raw.targetEntity.trim(),
  };
  if (raw.limit !== undefined) {
    normalized.limit = raw.limit;
  }
  if (raw.idempotencyKey !== undefined) {
    normalized.idempotencyKey = raw.idempotencyKey.trim();
  }
  return normalized;
}

export function createImportPreviewHandler(deps: ImportPreviewHandlerDeps) {
  return async function importPreviewHandler(
    raw: ImportPreviewRequest,
  ): Promise<HandlerResponse<ImportPreviewResult>> {
    try {
      const input = validateImportPreviewRequest(raw);
      const data = await deps.service.preview(input);
      return { ok: true, data };
    } catch (err) {
      if (err instanceof ImportPreviewError) {
        return {
          ok: false,
          error: { code: err.code, message: err.message },
        };
      }
      const message = err instanceof Error ? err.message : 'unknown error';
      return {
        ok: false,
        error: { code: ImportPreviewErrorCode.INTERNAL, message },
      };
    }
  };
}
