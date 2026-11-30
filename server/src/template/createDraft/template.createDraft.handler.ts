import { randomUUID } from 'node:crypto';

export type TemplateStatus = 'draft' | 'published' | 'archived';

export interface TemplateDraftRecord {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  description: string | null;
  status: TemplateStatus;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDraftInput {
  tenantId: string;
  code: string;
  name: string;
  description?: string;
  createdBy: string;
  requestId?: string;
}

export interface CreateDraftRequest {
  tenantId?: unknown;
  code?: unknown;
  name?: unknown;
  description?: unknown;
  createdBy?: unknown;
  requestId?: unknown;
}

export interface CreateDraftResponse {
  ok: true;
  data: TemplateDraftRecord;
  idempotent: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_DRAFT'
  | 'INTERNAL_ERROR';

export interface ErrorResponse {
  ok: false;
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult = CreateDraftResponse | ErrorResponse;

export interface TemplateRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<TemplateDraftRecord | null>;
  findByCode(tenantId: string, code: string): Promise<TemplateDraftRecord | null>;
  insertDraft(
    input: CreateDraftInput,
    idempotencyKey: string,
  ): Promise<TemplateDraftRecord>;
}

export class InMemoryTemplateRepo implements TemplateRepo {
  private readonly byIdempotency = new Map<string, TemplateDraftRecord>();
  private readonly byCode = new Map<string, TemplateDraftRecord>();

  private key(tenantId: string, value: string): string {
    return `${tenantId}::${value}`;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<TemplateDraftRecord | null> {
    return this.byIdempotency.get(this.key(tenantId, idempotencyKey)) ?? null;
  }

  async findByCode(
    tenantId: string,
    code: string,
  ): Promise<TemplateDraftRecord | null> {
    return this.byCode.get(this.key(tenantId, code)) ?? null;
  }

  async insertDraft(
    input: CreateDraftInput,
    idempotencyKey: string,
  ): Promise<TemplateDraftRecord> {
    const now = new Date().toISOString();
    const record: TemplateDraftRecord = {
      id: randomUUID(),
      tenantId: input.tenantId,
      code: input.code,
      name: input.name,
      description: input.description ?? null,
      status: 'draft',
      version: 1,
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
    };
    this.byIdempotency.set(this.key(input.tenantId, idempotencyKey), record);
    this.byCode.set(this.key(input.tenantId, input.code), record);
    return record;
  }
}

const CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{1,63}$/;
const MAX_NAME_LEN = 128;
const MAX_DESC_LEN = 1024;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalid(message: string, details?: Record<string, unknown>): ErrorResponse {
  return { ok: false, code: 'INVALID_ARGUMENT', message, details };
}

export function validateCreateDraftRequest(
  raw: CreateDraftRequest,
): { ok: true; value: CreateDraftInput } | ErrorResponse {
  // 【2026-11-29 01:3x A1′ 行为验证抓出的实现缺陷】原实现直接对 **未 trim** 的字段
  // 做格式校验——' TPL_A ' 这类带首尾空格但语义合法的输入会被判非法（测试红）。
  // 正确顺序：先 trim 规范化，再校验格式、再返回规范化后的值。
  const req: CreateDraftRequest = {
    ...raw,
    tenantId: typeof raw?.tenantId === 'string' ? raw.tenantId.trim() : raw?.tenantId,
    code: typeof raw?.code === 'string' ? raw.code.trim() : raw?.code,
    name: typeof raw?.name === 'string' ? raw.name.trim() : raw?.name,
    createdBy: typeof raw?.createdBy === 'string' ? raw.createdBy.trim() : raw?.createdBy,
  } as CreateDraftRequest;

  if (!isNonEmptyString(req.tenantId)) {
    return invalid('tenantId is required and must be a non-empty string', {
      field: 'tenantId',
    });
  }
  if (!isNonEmptyString(req.code)) {
    return invalid('code is required and must be a non-empty string', {
      field: 'code',
    });
  }
  if (!CODE_PATTERN.test(req.code)) {
    return invalid(
      'code must start with a letter and contain only letters, digits, _ or - (2-64 chars)',
      { field: 'code' },
    );
  }
  if (!isNonEmptyString(req.name)) {
    return invalid('name is required and must be a non-empty string', {
      field: 'name',
    });
  }
  if (req.name.trim().length > MAX_NAME_LEN) {
    return invalid(`name must be at most ${MAX_NAME_LEN} characters`, {
      field: 'name',
    });
  }
  if (req.description !== undefined && req.description !== null) {
    if (typeof req.description !== 'string') {
      return invalid('description must be a string when provided', {
        field: 'description',
      });
    }
    if (req.description.length > MAX_DESC_LEN) {
      return invalid(`description must be at most ${MAX_DESC_LEN} characters`, {
        field: 'description',
      });
    }
  }
  if (!isNonEmptyString(req.createdBy)) {
    return invalid('createdBy is required and must be a non-empty string', {
      field: 'createdBy',
    });
  }
  if (req.requestId !== undefined && req.requestId !== null) {
    if (typeof req.requestId !== 'string' || req.requestId.trim().length === 0) {
      return invalid('requestId must be a non-empty string when provided', {
        field: 'requestId',
      });
    }
  }

  const value: CreateDraftInput = {
    tenantId: req.tenantId.trim(),
    code: req.code.trim(),
    name: req.name.trim(),
    createdBy: req.createdBy.trim(),
  };
  if (typeof req.description === 'string') {
    value.description = req.description;
  }
  if (typeof req.requestId === 'string') {
    value.requestId = req.requestId.trim();
  }
  return { ok: true, value };
}

export class CreateDraftService {
  constructor(private readonly repo: TemplateRepo) {}

  async createDraft(input: CreateDraftInput): Promise<HandlerResult> {
    const idempotencyKey = input.requestId ?? input.code;

    const existingByKey = await this.repo.findByIdempotencyKey(
      input.tenantId,
      idempotencyKey,
    );
    if (existingByKey) {
      return { ok: true, data: existingByKey, idempotent: true };
    }

    const existingByCode = await this.repo.findByCode(input.tenantId, input.code);
    if (existingByCode) {
      return {
        ok: false,
        code: 'DUPLICATE_DRAFT',
        message: `template code '${input.code}' already exists in tenant`,
        details: { field: 'code', existingId: existingByCode.id },
      };
    }

    const record = await this.repo.insertDraft(input, idempotencyKey);
    return { ok: true, data: record, idempotent: false };
  }
}

export function createCreateDraftHandler(repo: TemplateRepo) {
  const service = new CreateDraftService(repo);
  return async function handler(req: CreateDraftRequest): Promise<HandlerResult> {
    const validated = validateCreateDraftRequest(req);
    if ('ok' in validated && validated.ok === false) {
      return validated;
    }
    if (!('ok' in validated) || validated.ok !== true) {
      return {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: 'unexpected validation state',
      };
    }
    try {
      return await service.createDraft(validated.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return { ok: false, code: 'INTERNAL_ERROR', message };
    }
  };
}

export const createDraftHandler = createCreateDraftHandler(
  new InMemoryTemplateRepo(),
);
