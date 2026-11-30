import { randomUUID } from 'node:crypto';

/**
 * template.reviseDraft
 *
 * 模块: M-template / 域: template
 * 业务: 基于已存在的模板草稿生成一个新版本修订（revise draft）。
 *
 * 分层（合并在本文件内）：
 *  - handler: 入参校验 + 编排 + 错误码
 *  - service: 业务规则（版本递增、状态校验、幂等）
 *  - repo:    数据访问（内存实现，接口可替换为真实 DB 适配器）
 */

/* ------------------------------------------------------------------ */
/* 错误码与错误类型                                                     */
/* ------------------------------------------------------------------ */

export const TemplateReviseDraftErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  INTERNAL: 'INTERNAL',
} as const;

export type TemplateReviseDraftErrorCode =
  (typeof TemplateReviseDraftErrorCode)[keyof typeof TemplateReviseDraftErrorCode];

export class TemplateReviseDraftError extends Error {
  readonly code: TemplateReviseDraftErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: TemplateReviseDraftErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'TemplateReviseDraftError';
    this.code = code;
    this.details = details;
  }
}

/** 泛型化类型守卫：入参类型必须泛型化，避免收窄失败。 */
export function isTemplateReviseDraftError<T>(
  value: T | TemplateReviseDraftError,
): value is TemplateReviseDraftError {
  return value instanceof TemplateReviseDraftError;
}

/* ------------------------------------------------------------------ */
/* 领域模型                                                             */
/* ------------------------------------------------------------------ */

export type TemplateDraftStatus = 'draft' | 'published' | 'archived';

export interface TemplateDraftRecord {
  readonly id: string;
  readonly templateId: string;
  readonly tenantId: string;
  readonly version: number;
  readonly status: TemplateDraftStatus;
  readonly title: string;
  readonly content: string;
  readonly revisionOf: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/* ------------------------------------------------------------------ */
/* 请求 / 响应                                                          */
/* ------------------------------------------------------------------ */

export interface ReviseDraftRequest {
  /** 被修订的草稿 id */
  draftId: string;
  /** 租户 id（多租户隔离） */
  tenantId: string;
  /** 幂等键：同一 tenantId + idempotencyKey 重复提交返回同一结果 */
  idempotencyKey: string;
  /** 可选：修订后的标题，缺省沿用原草稿标题 */
  title?: string;
  /** 可选：修订后的内容，缺省沿用原草稿内容 */
  content?: string;
}

export interface ReviseDraftResponse {
  draftId: string;
  templateId: string;
  tenantId: string;
  version: number;
  status: TemplateDraftStatus;
  title: string;
  content: string;
  revisionOf: string;
  createdAt: string;
  /** true 表示命中幂等缓存，未产生新版本 */
  idempotentReplay: boolean;
}

/* ------------------------------------------------------------------ */
/* repo 层（内存实现，可替换）                                          */
/* ------------------------------------------------------------------ */

export interface TemplateDraftRepo {
  findById(tenantId: string, draftId: string): Promise<TemplateDraftRecord | null>;
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<TemplateDraftRecord | null>;
  saveIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
    draftId: string,
  ): Promise<void>;
  insert(record: TemplateDraftRecord): Promise<TemplateDraftRecord>;
  maxVersion(tenantId: string, templateId: string): Promise<number>;
}

export class InMemoryTemplateDraftRepo implements TemplateDraftRepo {
  private readonly drafts = new Map<string, TemplateDraftRecord>();
  private readonly idempotency = new Map<string, string>();

  private draftKey(tenantId: string, draftId: string): string {
    return `${tenantId}::${draftId}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findById(tenantId: string, draftId: string): Promise<TemplateDraftRecord | null> {
    return this.drafts.get(this.draftKey(tenantId, draftId)) ?? null;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<TemplateDraftRecord | null> {
    const draftId = this.idempotency.get(this.idemKey(tenantId, idempotencyKey));
    if (draftId === undefined) {
      return null;
    }
    return this.drafts.get(this.draftKey(tenantId, draftId)) ?? null;
  }

  async saveIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
    draftId: string,
  ): Promise<void> {
    this.idempotency.set(this.idemKey(tenantId, idempotencyKey), draftId);
  }

  async insert(record: TemplateDraftRecord): Promise<TemplateDraftRecord> {
    this.drafts.set(this.draftKey(record.tenantId, record.id), record);
    return record;
  }

  async maxVersion(tenantId: string, templateId: string): Promise<number> {
    let max = 0;
    for (const record of this.drafts.values()) {
      if (record.tenantId === tenantId && record.templateId === templateId) {
        if (record.version > max) {
          max = record.version;
        }
      }
    }
    return max;
  }
}

/* ------------------------------------------------------------------ */
/* 依赖注入                                                             */
/* ------------------------------------------------------------------ */

export interface ReviseDraftDeps {
  repo: TemplateDraftRepo;
  /** 新 id 生成器；默认 randomUUID（两边都是函数，类型一致） */
  newId?: () => string;
  /** 时钟；默认 () => new Date().toISOString() */
  now?: () => string;
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                             */
/* ------------------------------------------------------------------ */

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertReviseDraftRequest(input: unknown): asserts input is ReviseDraftRequest {
  if (input === null || typeof input !== 'object') {
    throw new TemplateReviseDraftError(
      TemplateReviseDraftErrorCode.INVALID_ARGUMENT,
      'request body must be an object',
    );
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw['draftId'])) {
    throw new TemplateReviseDraftError(
      TemplateReviseDraftErrorCode.INVALID_ARGUMENT,
      'draftId is required and must be a non-empty string',
      { field: 'draftId' },
    );
  }
  if (!isNonEmptyString(raw['tenantId'])) {
    throw new TemplateReviseDraftError(
      TemplateReviseDraftErrorCode.INVALID_ARGUMENT,
      'tenantId is required and must be a non-empty string',
      { field: 'tenantId' },
    );
  }
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    throw new TemplateReviseDraftError(
      TemplateReviseDraftErrorCode.INVALID_ARGUMENT,
      'idempotencyKey is required and must be a non-empty string',
      { field: 'idempotencyKey' },
    );
  }
  const title = raw['title'];
  if (title !== undefined && typeof title !== 'string') {
    throw new TemplateReviseDraftError(
      TemplateReviseDraftErrorCode.INVALID_ARGUMENT,
      'title must be a string when provided',
      { field: 'title' },
    );
  }
  const content = raw['content'];
  if (content !== undefined && typeof content !== 'string') {
    throw new TemplateReviseDraftError(
      TemplateReviseDraftErrorCode.INVALID_ARGUMENT,
      'content must be a string when provided',
      { field: 'content' },
    );
  }
}

/* ------------------------------------------------------------------ */
/* service 层                                                           */
/* ------------------------------------------------------------------ */

function toResponse(record: TemplateDraftRecord, idempotentReplay: boolean): ReviseDraftResponse {
  return {
    draftId: record.id,
    templateId: record.templateId,
    tenantId: record.tenantId,
    version: record.version,
    status: record.status,
    title: record.title,
    content: record.content,
    revisionOf: record.revisionOf ?? '',
    createdAt: record.createdAt,
    idempotentReplay,
  };
}

export async function reviseDraftService(
  deps: ReviseDraftDeps,
  request: ReviseDraftRequest,
): Promise<ReviseDraftResponse> {
  const { repo } = deps;
  const newId: () => string = deps.newId ?? randomUUID;
  const now: () => string = deps.now ?? (() => new Date().toISOString());

  // 幂等：同一 tenant + idempotencyKey 直接返回既有结果
  const replay = await repo.findByIdempotencyKey(request.tenantId, request.idempotencyKey);
  if (replay !== null) {
    return toResponse(replay, true);
  }

  const source = await repo.findById(request.tenantId, request.draftId);
  if (source === null) {
    throw new TemplateReviseDraftError(
      TemplateReviseDraftErrorCode.NOT_FOUND,
      `draft not found: ${request.draftId}`,
      { draftId: request.draftId },
    );
  }

  if (source.status === 'archived') {
    throw new TemplateReviseDraftError(
      TemplateReviseDraftErrorCode.CONFLICT,
      `cannot revise an archived draft: ${request.draftId}`,
      { draftId: request.draftId, status: source.status },
    );
  }

  const currentMax = await repo.maxVersion(request.tenantId, source.templateId);
  const nextVersion = Math.max(currentMax, source.version) + 1;
  const timestamp = now();

  const record: TemplateDraftRecord = {
    id: newId(),
    templateId: source.templateId,
    tenantId: source.tenantId,
    version: nextVersion,
    status: 'draft',
    title: request.title ?? source.title,
    content: request.content ?? source.content,
    revisionOf: source.id,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  const saved = await repo.insert(record);
  await repo.saveIdempotencyKey(request.tenantId, request.idempotencyKey, saved.id);

  return toResponse(saved, false);
}

/* ------------------------------------------------------------------ */
/* handler 层                                                           */
/* ------------------------------------------------------------------ */

export interface HandlerResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: { code: TemplateReviseDraftErrorCode; message: string; details?: Record<string, unknown> };
}

export type ReviseDraftHandler = (input: unknown) => Promise<HandlerResult<ReviseDraftResponse>>;

export function createReviseDraftHandler(deps: ReviseDraftDeps): ReviseDraftHandler {
  return async function handleReviseDraft(input: unknown): Promise<HandlerResult<ReviseDraftResponse>> {
    try {
      assertReviseDraftRequest(input);
      const data = await reviseDraftService(deps, input);
      return { ok: true, status: data.idempotentReplay ? 200 : 201, data };
    } catch (err: unknown) {
      if (isTemplateReviseDraftError(err)) {
        const status =
          err.code === TemplateReviseDraftErrorCode.INVALID_ARGUMENT
            ? 400
            : err.code === TemplateReviseDraftErrorCode.NOT_FOUND
              ? 404
              : err.code === TemplateReviseDraftErrorCode.CONFLICT
                ? 409
                : 500;
        return {
          ok: false,
          status,
          error: { code: err.code, message: err.message, details: err.details },
        };
      }
      const message = err instanceof Error ? err.message : 'unknown error';
      return {
        ok: false,
        status: 500,
        error: { code: TemplateReviseDraftErrorCode.INTERNAL, message },
      };
    }
  };
}
