import { randomUUID } from 'node:crypto';

/** 部门草稿修订请求 */
export interface ReviseDraftRequest {
  /** 部门草稿 ID */
  draftId: string;
  /** 修订后的部门名称 */
  name?: string;
  /** 修订后的上级部门 ID，null 表示置为顶级 */
  parentId?: string | null;
  /** 修订后的负责人 ID */
  leaderId?: string | null;
  /** 修订后的排序号 */
  sortOrder?: number;
  /** 修订后的备注 */
  remark?: string | null;
  /** 乐观锁版本号 */
  version: number;
  /** 幂等键 */
  idempotencyKey: string;
}

/** 部门草稿修订响应 */
export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revised';
  draftId: string;
  version: number;
  revisedAt: string;
}

/** 部门草稿实体 */
export interface DepartmentDraft {
  draftId: string;
  tenantId: string;
  name: string;
  parentId: string | null;
  leaderId: string | null;
  sortOrder: number;
  remark: string | null;
  version: number;
  updatedAt: string;
}

/** 错误码 */
export type DepartmentErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

/** 业务错误 */
export class DepartmentError extends Error {
  readonly code: DepartmentErrorCode;
  readonly status: number;

  constructor(code: DepartmentErrorCode, message: string, status: number) {
    super(message);
    this.name = 'DepartmentError';
    this.code = code;
    this.status = status;
  }
}

/** 泛型错误类型守卫，避免入参写死具体联合导致收窄失败 */
export function isDepartmentError<T>(v: T | DepartmentError): v is DepartmentError {
  return v instanceof DepartmentError;
}

/** 数据访问层接口 */
export interface DepartmentDraftRepo {
  findById(tenantId: string, draftId: string): Promise<DepartmentDraft | null>;
  save(draft: DepartmentDraft): Promise<void>;
  findReceipt(tenantId: string, idempotencyKey: string): Promise<ReviseDraftResponse | null>;
  saveReceipt(tenantId: string, receipt: ReviseDraftResponse): Promise<void>;
}

/** 内存实现，便于测试与本地运行 */
export class InMemoryDepartmentDraftRepo implements DepartmentDraftRepo {
  private readonly drafts = new Map<string, DepartmentDraft>();
  private readonly receipts = new Map<string, ReviseDraftResponse>();

  private draftKey(tenantId: string, draftId: string): string {
    return `${tenantId}::${draftId}`;
  }

  private receiptKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  seed(draft: DepartmentDraft): void {
    this.drafts.set(this.draftKey(draft.tenantId, draft.draftId), { ...draft });
  }

  async findById(tenantId: string, draftId: string): Promise<DepartmentDraft | null> {
    const found = this.drafts.get(this.draftKey(tenantId, draftId));
    return found ? { ...found } : null;
  }

  async save(draft: DepartmentDraft): Promise<void> {
    this.drafts.set(this.draftKey(draft.tenantId, draft.draftId), { ...draft });
  }

  async findReceipt(tenantId: string, idempotencyKey: string): Promise<ReviseDraftResponse | null> {
    const found = this.receipts.get(this.receiptKey(tenantId, idempotencyKey));
    return found ? { ...found } : null;
  }

  async saveReceipt(tenantId: string, receipt: ReviseDraftResponse): Promise<void> {
    this.receipts.set(this.receiptKey(tenantId, receipt.idempotencyKey), { ...receipt });
  }
}

/** handler 依赖注入 */
export interface ReviseDraftDeps {
  repo: DepartmentDraftRepo;
  newId?: () => string;
  now?: () => Date;
}

/** 入参校验：运行时判空，不改变静态类型 */
function assertRequest(req: ReviseDraftRequest): void {
  if (req == null || typeof req !== 'object') {
    throw new DepartmentError('INVALID_ARGUMENT', 'request must be an object', 400);
  }
  if (typeof req.draftId !== 'string' || req.draftId.trim().length === 0) {
    throw new DepartmentError('INVALID_ARGUMENT', 'draftId is required', 400);
  }
  if (typeof req.idempotencyKey !== 'string' || req.idempotencyKey.trim().length === 0) {
    throw new DepartmentError('INVALID_ARGUMENT', 'idempotencyKey is required', 400);
  }
  if (typeof req.version !== 'number' || !Number.isInteger(req.version) || req.version < 1) {
    throw new DepartmentError('INVALID_ARGUMENT', 'version must be a positive integer', 400);
  }
  if (req.name !== undefined) {
    if (typeof req.name !== 'string' || req.name.trim().length === 0) {
      throw new DepartmentError('INVALID_ARGUMENT', 'name must be a non-empty string', 400);
    }
  }
  if (req.parentId !== undefined && req.parentId !== null) {
    if (typeof req.parentId !== 'string' || req.parentId.trim().length === 0) {
      throw new DepartmentError('INVALID_ARGUMENT', 'parentId must be a non-empty string or null', 400);
    }
  }
  if (req.leaderId !== undefined && req.leaderId !== null) {
    if (typeof req.leaderId !== 'string' || req.leaderId.trim().length === 0) {
      throw new DepartmentError('INVALID_ARGUMENT', 'leaderId must be a non-empty string or null', 400);
    }
  }
  if (req.sortOrder !== undefined) {
    if (typeof req.sortOrder !== 'number' || !Number.isInteger(req.sortOrder) || req.sortOrder < 0) {
      throw new DepartmentError('INVALID_ARGUMENT', 'sortOrder must be a non-negative integer', 400);
    }
  }
  if (req.remark !== undefined && req.remark !== null) {
    if (typeof req.remark !== 'string') {
      throw new DepartmentError('INVALID_ARGUMENT', 'remark must be a string or null', 400);
    }
  }
  const hasChange =
    req.name !== undefined ||
    req.parentId !== undefined ||
    req.leaderId !== undefined ||
    req.sortOrder !== undefined ||
    req.remark !== undefined;
  if (!hasChange) {
    throw new DepartmentError('INVALID_ARGUMENT', 'at least one field must be revised', 400);
  }
}

/** 业务层：修订草稿 */
async function reviseDraft(
  tenantId: string,
  req: ReviseDraftRequest,
  deps: ReviseDraftDeps,
): Promise<ReviseDraftResponse> {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  const existingReceipt = await deps.repo.findReceipt(tenantId, req.idempotencyKey);
  if (existingReceipt) {
    if (existingReceipt.draftId !== req.draftId) {
      throw new DepartmentError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey already used for another draft',
        409,
      );
    }
    return existingReceipt;
  }

  const draft = await deps.repo.findById(tenantId, req.draftId);
  if (!draft) {
    throw new DepartmentError('DRAFT_NOT_FOUND', `draft ${req.draftId} not found`, 404);
  }
  if (draft.version !== req.version) {
    throw new DepartmentError(
      'VERSION_CONFLICT',
      `expected version ${draft.version}, got ${req.version}`,
      409,
    );
  }

  const next: DepartmentDraft = {
    ...draft,
    name: req.name !== undefined ? req.name.trim() : draft.name,
    parentId: req.parentId !== undefined ? req.parentId : draft.parentId,
    leaderId: req.leaderId !== undefined ? req.leaderId : draft.leaderId,
    sortOrder: req.sortOrder !== undefined ? req.sortOrder : draft.sortOrder,
    remark: req.remark !== undefined ? req.remark : draft.remark,
    version: draft.version + 1,
    updatedAt: now().toISOString(),
  };

  await deps.repo.save(next);

  const receipt: ReviseDraftResponse = {
    receiptId: newId(),
    idempotencyKey: req.idempotencyKey,
    resultKind: 'revised',
    draftId: next.draftId,
    version: next.version,
    revisedAt: next.updatedAt,
  };
  await deps.repo.saveReceipt(tenantId, receipt);
  return receipt;
}

/** 统一响应包装 */
export interface HandlerResult<T> {
  ok: boolean;
  data?: T;
  error?: { code: DepartmentErrorCode; message: string };
}

/** handler：入参校验 + 编排 */
export async function handler(
  tenantId: string,
  req: ReviseDraftRequest,
  deps: ReviseDraftDeps,
): Promise<HandlerResult<ReviseDraftResponse>> {
  try {
    if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
      throw new DepartmentError('INVALID_ARGUMENT', 'tenantId is required', 400);
    }
    assertRequest(req);
    const data = await reviseDraft(tenantId, req, deps);
    return { ok: true, data };
  } catch (err) {
    if (isDepartmentError(err)) {
      return { ok: false, error: { code: err.code, message: err.message } };
    }
    const message = err instanceof Error ? err.message : 'unknown error';
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message } };
  }
}
