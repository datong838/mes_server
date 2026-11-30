import { createHash } from 'node:crypto';

export type ResultKind = 'published' | 'already_published';

export interface PublishDraftRequest {
  /** 采样方法草稿 ID */
  draftId: string;
  /** 幂等键，客户端生成，重复提交返回同一回执 */
  idempotencyKey: string;
  /** 发布备注，可选 */
  remark?: string;
  /** 操作人 */
  operatorId: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_NOT_PUBLISHABLE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/** 草稿状态 */
export type DraftStatus = 'draft' | 'published' | 'archived';

export interface SamplingMethodDraftRecord {
  draftId: string;
  status: DraftStatus;
  version: number;
  name: string;
  updatedAt: string;
}

/** 幂等回执记录 */
export interface PublishReceiptRecord {
  idempotencyKey: string;
  draftId: string;
  receiptId: string;
  resultKind: ResultKind;
  version: number;
  publishedAt: string;
}

/** repo 层接口：数据访问 */
export interface SamplingMethodRepo {
  findDraft(draftId: string): Promise<SamplingMethodDraftRecord | null>;
  findReceiptByKey(idempotencyKey: string): Promise<PublishReceiptRecord | null>;
  saveReceipt(receipt: PublishReceiptRecord): Promise<void>;
  markPublished(draftId: string, version: number, publishedAt: string): Promise<void>;
}

/** 内存 repo 实现，便于测试与本地运行 */
export class InMemorySamplingMethodRepo implements SamplingMethodRepo {
  private readonly drafts = new Map<string, SamplingMethodDraftRecord>();
  private readonly receipts = new Map<string, PublishReceiptRecord>();

  constructor(seed?: SamplingMethodDraftRecord[]) {
    if (seed) {
      for (const d of seed) {
        this.drafts.set(d.draftId, { ...d });
      }
    }
  }

  async findDraft(draftId: string): Promise<SamplingMethodDraftRecord | null> {
    const found = this.drafts.get(draftId);
    return found ? { ...found } : null;
  }

  async findReceiptByKey(idempotencyKey: string): Promise<PublishReceiptRecord | null> {
    const found = this.receipts.get(idempotencyKey);
    return found ? { ...found } : null;
  }

  async saveReceipt(receipt: PublishReceiptRecord): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, { ...receipt });
  }

  async markPublished(draftId: string, version: number, publishedAt: string): Promise<void> {
    const found = this.drafts.get(draftId);
    if (!found) {
      return;
    }
    this.drafts.set(draftId, {
      ...found,
      status: 'published',
      version,
      updatedAt: publishedAt,
    });
  }
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** 入参校验 */
export function validateRequest(input: unknown): HandlerResult<PublishDraftRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.draftId) || !ID_PATTERN.test(raw.draftId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'draftId is required and must match ^[A-Za-z0-9_-]{1,64}$',
        details: { field: 'draftId' },
      },
    };
  }

  if (!isNonEmptyString(raw.idempotencyKey) || !KEY_PATTERN.test(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey is required and must match ^[A-Za-z0-9_.:-]{8,128}$',
        details: { field: 'idempotencyKey' },
      },
    };
  }

  if (!isNonEmptyString(raw.operatorId) || !ID_PATTERN.test(raw.operatorId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'operatorId is required and must match ^[A-Za-z0-9_-]{1,64}$',
        details: { field: 'operatorId' },
      },
    };
  }

  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'remark must be a string when provided',
        details: { field: 'remark' },
      },
    };
  }

  if (typeof raw.remark === 'string' && raw.remark.length > 512) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'remark must be at most 512 characters',
        details: { field: 'remark' },
      },
    };
  }

  const req: PublishDraftRequest = {
    draftId: raw.draftId,
    idempotencyKey: raw.idempotencyKey,
    operatorId: raw.operatorId,
  };
  if (typeof raw.remark === 'string') {
    req.remark = raw.remark;
  }
  return { ok: true, data: req };
}

function buildReceiptId(draftId: string, idempotencyKey: string, version: number): string {
  const digest = createHash('sha256')
    .update(`${draftId}|${idempotencyKey}|${version}`)
    .digest('hex')
    .slice(0, 24);
  return `rcpt_${digest}`;
}

/** service 层：发布草稿业务逻辑 */
export async function publishDraft(
  repo: SamplingMethodRepo,
  req: PublishDraftRequest,
  now: () => Date = () => new Date(),
): Promise<HandlerResult<PublishDraftResponse>> {
  const existingReceipt = await repo.findReceiptByKey(req.idempotencyKey);
  if (existingReceipt) {
    if (existingReceipt.draftId !== req.draftId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different draft',
          details: {
            idempotencyKey: req.idempotencyKey,
            boundDraftId: existingReceipt.draftId,
          },
        },
      };
    }
    return {
      ok: true,
      data: {
        receiptId: existingReceipt.receiptId,
        idempotencyKey: existingReceipt.idempotencyKey,
        resultKind: 'already_published',
        draftId: existingReceipt.draftId,
        version: existingReceipt.version,
        publishedAt: existingReceipt.publishedAt,
      },
    };
  }

  const draft = await repo.findDraft(req.draftId);
  if (!draft) {
    return {
      ok: false,
      error: {
        code: 'DRAFT_NOT_FOUND',
        message: `sampling method draft not found: ${req.draftId}`,
        details: { draftId: req.draftId },
      },
    };
  }

  if (draft.status === 'archived') {
    return {
      ok: false,
      error: {
        code: 'DRAFT_NOT_PUBLISHABLE',
        message: 'archived draft cannot be published',
        details: { draftId: req.draftId, status: draft.status },
      },
    };
  }

  const publishedAt = now().toISOString();
  const nextVersion = draft.status === 'published' ? draft.version : draft.version + 1;
  const receiptId = buildReceiptId(req.draftId, req.idempotencyKey, nextVersion);

  await repo.markPublished(req.draftId, nextVersion, publishedAt);
  await repo.saveReceipt({
    idempotencyKey: req.idempotencyKey,
    draftId: req.draftId,
    receiptId,
    resultKind: 'published',
    version: nextVersion,
    publishedAt,
  });

  return {
    ok: true,
    data: {
      receiptId,
      idempotencyKey: req.idempotencyKey,
      resultKind: 'published',
      draftId: req.draftId,
      version: nextVersion,
      publishedAt,
    },
  };
}

/** handler 层：入参校验 + 编排 */
export function createPublishDraftHandler(
  repo: SamplingMethodRepo,
  now: () => Date = () => new Date(),
): (req: unknown) => Promise<HandlerResult<PublishDraftResponse>> {
  return async (req: unknown) => {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return validated;
    }
    return publishDraft(repo, validated.data, now);
  };
}

/** 默认 handler，使用进程内内存 repo */
export const handler = createPublishDraftHandler(new InMemorySamplingMethodRepo());

export default handler;
