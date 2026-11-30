import { createHash } from 'node:crypto';

/**
 * dataset.reviseDraft
 *
 * 修订数据集草稿：对已存在的 dataset 草稿应用一组字段修订（patch），
 * 采用乐观并发（expectedRevision）+ 幂等键（idempotencyKey）保证重复提交安全。
 *
 * 分层：
 *  - handler: 入参校验 + 编排 + 错误码
 *  - service: 业务规则（状态机、字段白名单、修订号递增）
 *  - repo:    数据访问（内存实现，接口可替换为真实 DB 适配器）
 */

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export type DatasetDraftStatus = 'draft' | 'revising' | 'published' | 'archived';

export interface DatasetDraftRecord {
  datasetId: string;
  tenantId: string;
  status: DatasetDraftStatus;
  revision: number;
  name: string;
  description: string;
  tags: string[];
  updatedAt: string;
}

export interface ReviseDraftPatch {
  name?: string;
  description?: string;
  tags?: string[];
}

export interface ReviseDraftRequest {
  tenantId: string;
  datasetId: string;
  expectedRevision: number;
  idempotencyKey: string;
  patch: ReviseDraftPatch;
}

export interface ReviseDraftResponse {
  datasetId: string;
  revision: number;
  status: DatasetDraftStatus;
  appliedFields: string[];
  updatedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_REVISION'
  | 'INVALID_STATE'
  | 'IDEMPOTENCY_MISMATCH';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface HandlerSuccess {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

// ---------------------------------------------------------------------------
// repo 层
// ---------------------------------------------------------------------------

export interface DatasetDraftRepo {
  findById(tenantId: string, datasetId: string): Promise<DatasetDraftRecord | undefined>;
  save(record: DatasetDraftRecord): Promise<void>;
  findIdempotency(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<{ fingerprint: string; response: ReviseDraftResponse } | undefined>;
  saveIdempotency(
    tenantId: string,
    idempotencyKey: string,
    fingerprint: string,
    response: ReviseDraftResponse,
  ): Promise<void>;
}

export class InMemoryDatasetDraftRepo implements DatasetDraftRepo {
  private readonly drafts = new Map<string, DatasetDraftRecord>();
  private readonly idempotency = new Map<
    string,
    { fingerprint: string; response: ReviseDraftResponse }
  >();

  private draftKey(tenantId: string, datasetId: string): string {
    return `${tenantId}::${datasetId}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findById(tenantId: string, datasetId: string): Promise<DatasetDraftRecord | undefined> {
    const found = this.drafts.get(this.draftKey(tenantId, datasetId));
    return found ? { ...found, tags: [...found.tags] } : undefined;
  }

  async save(record: DatasetDraftRecord): Promise<void> {
    this.drafts.set(this.draftKey(record.tenantId, record.datasetId), {
      ...record,
      tags: [...record.tags],
    });
  }

  async findIdempotency(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<{ fingerprint: string; response: ReviseDraftResponse } | undefined> {
    const found = this.idempotency.get(this.idemKey(tenantId, idempotencyKey));
    return found ? { fingerprint: found.fingerprint, response: { ...found.response } } : undefined;
  }

  async saveIdempotency(
    tenantId: string,
    idempotencyKey: string,
    fingerprint: string,
    response: ReviseDraftResponse,
  ): Promise<void> {
    this.idempotency.set(this.idemKey(tenantId, idempotencyKey), {
      fingerprint,
      response: { ...response },
    });
  }

  /** 测试辅助：预置草稿 */
  seed(record: DatasetDraftRecord): void {
    this.drafts.set(this.draftKey(record.tenantId, record.datasetId), {
      ...record,
      tags: [...record.tags],
    });
  }
}

// ---------------------------------------------------------------------------
// 校验工具
// ---------------------------------------------------------------------------

const MAX_NAME_LEN = 128;
const MAX_DESC_LEN = 2048;
const MAX_TAGS = 32;
const MAX_TAG_LEN = 64;
const MAX_IDEM_KEY_LEN = 128;
const ALLOWED_PATCH_FIELDS = new Set(['name', 'description', 'tags']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string, details?: Record<string, unknown>): HandlerError {
  return { ok: false, code: 'INVALID_ARGUMENT', message, ...(details ? { details } : {}) };
}

function validateRequest(input: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (!isPlainObject(input)) {
    return invalid('request body must be an object');
  }

  const { tenantId, datasetId, expectedRevision, idempotencyKey, patch } = input;

  if (!isNonEmptyString(tenantId)) {
    return invalid('tenantId is required');
  }
  if (!isNonEmptyString(datasetId)) {
    return invalid('datasetId is required');
  }
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return invalid('expectedRevision must be a non-negative integer');
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return invalid('idempotencyKey is required');
  }
  if (idempotencyKey.length > MAX_IDEM_KEY_LEN) {
    return invalid(`idempotencyKey exceeds max length ${MAX_IDEM_KEY_LEN}`);
  }
  if (!isPlainObject(patch)) {
    return invalid('patch must be an object');
  }

  const patchKeys = Object.keys(patch);
  if (patchKeys.length === 0) {
    return invalid('patch must contain at least one field');
  }
  for (const key of patchKeys) {
    if (!ALLOWED_PATCH_FIELDS.has(key)) {
      return invalid(`patch field not allowed: ${key}`, { field: key });
    }
  }

  const normalizedPatch: ReviseDraftPatch = {};

  if ('name' in patch) {
    const name = patch['name'];
    if (!isNonEmptyString(name)) {
      return invalid('patch.name must be a non-empty string');
    }
    if (name.length > MAX_NAME_LEN) {
      return invalid(`patch.name exceeds max length ${MAX_NAME_LEN}`);
    }
    normalizedPatch.name = name.trim();
  }

  if ('description' in patch) {
    const description = patch['description'];
    if (typeof description !== 'string') {
      return invalid('patch.description must be a string');
    }
    if (description.length > MAX_DESC_LEN) {
      return invalid(`patch.description exceeds max length ${MAX_DESC_LEN}`);
    }
    normalizedPatch.description = description;
  }

  if ('tags' in patch) {
    const tags = patch['tags'];
    if (!Array.isArray(tags)) {
      return invalid('patch.tags must be an array of strings');
    }
    if (tags.length > MAX_TAGS) {
      return invalid(`patch.tags exceeds max size ${MAX_TAGS}`);
    }
    const seen = new Set<string>();
    const normalizedTags: string[] = [];
    for (const tag of tags) {
      if (!isNonEmptyString(tag)) {
        return invalid('patch.tags entries must be non-empty strings');
      }
      const trimmed = tag.trim();
      if (trimmed.length > MAX_TAG_LEN) {
        return invalid(`patch.tags entry exceeds max length ${MAX_TAG_LEN}`);
      }
      if (seen.has(trimmed)) {
        return invalid(`patch.tags contains duplicate entry: ${trimmed}`);
      }
      seen.add(trimmed);
      normalizedTags.push(trimmed);
    }
    normalizedPatch.tags = normalizedTags;
  }

  return {
    ok: true,
    value: {
      tenantId: tenantId.trim(),
      datasetId: datasetId.trim(),
      expectedRevision,
      idempotencyKey: idempotencyKey.trim(),
      patch: normalizedPatch,
    },
  };
}

function fingerprintOf(req: ReviseDraftRequest): string {
  const canonical = JSON.stringify({
    tenantId: req.tenantId,
    datasetId: req.datasetId,
    expectedRevision: req.expectedRevision,
    patch: {
      ...(req.patch.name !== undefined ? { name: req.patch.name } : {}),
      ...(req.patch.description !== undefined ? { description: req.patch.description } : {}),
      ...(req.patch.tags !== undefined ? { tags: req.patch.tags } : {}),
    },
  });
  return createHash('sha256').update(canonical).digest('hex');
}

// ---------------------------------------------------------------------------
// service 层
// ---------------------------------------------------------------------------

export class DatasetReviseDraftService {
  constructor(
    private readonly repo: DatasetDraftRepo,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async revise(req: ReviseDraftRequest): Promise<HandlerResult> {
    const fingerprint = fingerprintOf(req);

    const replay = await this.repo.findIdempotency(req.tenantId, req.idempotencyKey);
    if (replay) {
      if (replay.fingerprint !== fingerprint) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_MISMATCH',
          message: 'idempotencyKey reused with a different payload',
        };
      }
      return { ok: true, data: { ...replay.response, idempotentReplay: true } };
    }

    const draft = await this.repo.findById(req.tenantId, req.datasetId);
    if (!draft) {
      return { ok: false, code: 'NOT_FOUND', message: 'dataset draft not found' };
    }

    if (draft.status !== 'draft' && draft.status !== 'revising') {
      return {
        ok: false,
        code: 'INVALID_STATE',
        message: `dataset draft in status ${draft.status} cannot be revised`,
        details: { status: draft.status },
      };
    }

    if (draft.revision !== req.expectedRevision) {
      return {
        ok: false,
        code: 'CONFLICT_REVISION',
        message: 'expectedRevision does not match current revision',
        details: { currentRevision: draft.revision, expectedRevision: req.expectedRevision },
      };
    }

    const appliedFields: string[] = [];
    const next: DatasetDraftRecord = {
      ...draft,
      tags: [...draft.tags],
      revision: draft.revision + 1,
      status: 'revising',
      updatedAt: this.now().toISOString(),
    };

    if (req.patch.name !== undefined) {
      next.name = req.patch.name;
      appliedFields.push('name');
    }
    if (req.patch.description !== undefined) {
      next.description = req.patch.description;
      appliedFields.push('description');
    }
    if (req.patch.tags !== undefined) {
      next.tags = [...req.patch.tags];
      appliedFields.push('tags');
    }

    await this.repo.save(next);

    const response: ReviseDraftResponse = {
      datasetId: next.datasetId,
      revision: next.revision,
      status: next.status,
      appliedFields,
      updatedAt: next.updatedAt,
      idempotentReplay: false,
    };

    await this.repo.saveIdempotency(req.tenantId, req.idempotencyKey, fingerprint, response);

    return { ok: true, data: response };
  }
}

// ---------------------------------------------------------------------------
// handler 层
// ---------------------------------------------------------------------------

export interface HandlerDeps {
  repo?: DatasetDraftRepo;
  now?: () => Date;
}

export function createReviseDraftHandler(deps: HandlerDeps = {}) {
  const repo = deps.repo ?? new InMemoryDatasetDraftRepo();
  const service = new DatasetReviseDraftService(repo, deps.now);

  return async function reviseDraftHandler(input: unknown): Promise<HandlerResult> {
    const validated = validateRequest(input);
    if ('ok' in validated && validated.ok === false) {
      return validated;
    }
    if (!('ok' in validated) || validated.ok !== true) {
      return invalid('invalid request');
    }
    return service.revise(validated.value);
  };
}

export const reviseDraftHandler = createReviseDraftHandler();
