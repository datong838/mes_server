import { randomUUID } from 'node:crypto';

export type ResultKind = 'published' | 'replayed';

export interface PublishDraftRequest {
  /** 草稿标识（必填） */
  draftId: string;
  /** 幂等键（必填，重复提交返回同一回执） */
  idempotencyKey: string;
  /** 发布人 */
  operatorId?: string;
  /** 发布备注 */
  remark?: string;
}

export interface PublishDraftResponse {
  code: 'OK' | 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'CONFLICT';
  message: string;
  receiptId?: string;
  idempotencyKey?: string;
  resultKind?: ResultKind;
  draftId?: string;
  version?: number;
}

export interface DraftRecord {
  draftId: string;
  status: 'draft' | 'published';
  version: number;
  publishedAt?: string;
}

export interface PublishReceipt {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
}

/** 数据访问层（repo） */
export interface MoldDraftRepo {
  findDraft(draftId: string): Promise<DraftRecord | undefined>;
  markPublished(draftId: string, publishedAt: string): Promise<DraftRecord>;
  findReceipt(idempotencyKey: string): Promise<PublishReceipt | undefined>;
  saveReceipt(receipt: PublishReceipt): Promise<void>;
}

/** 内存实现，便于测试与本地运行 */
export class InMemoryMoldDraftRepo implements MoldDraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly receipts = new Map<string, PublishReceipt>();

  seedDraft(record: DraftRecord): void {
    this.drafts.set(record.draftId, { ...record });
  }

  async findDraft(draftId: string): Promise<DraftRecord | undefined> {
    const found = this.drafts.get(draftId);
    return found ? { ...found } : undefined;
  }

  async markPublished(draftId: string, publishedAt: string): Promise<DraftRecord> {
    const current = this.drafts.get(draftId);
    if (!current) {
      throw new Error(`draft not found: ${draftId}`);
    }
    const next: DraftRecord = {
      ...current,
      status: 'published',
      version: current.version + 1,
      publishedAt,
    };
    this.drafts.set(draftId, next);
    return { ...next };
  }

  async findReceipt(idempotencyKey: string): Promise<PublishReceipt | undefined> {
    const found = this.receipts.get(idempotencyKey);
    return found ? { ...found } : undefined;
  }

  async saveReceipt(receipt: PublishReceipt): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, { ...receipt });
  }
}

/** 业务层（service） */
export class PublishDraftService {
  constructor(
    private readonly repo: MoldDraftRepo,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => randomUUID(),
  ) {}

  async publish(req: PublishDraftRequest): Promise<PublishDraftResponse> {
    const existing = await this.repo.findReceipt(req.idempotencyKey);
    if (existing) {
      return {
        code: 'OK',
        message: 'duplicate publish request replayed',
        receiptId: existing.receiptId,
        idempotencyKey: existing.idempotencyKey,
        resultKind: 'replayed',
        draftId: existing.draftId,
        version: existing.version,
      };
    }

    const draft = await this.repo.findDraft(req.draftId);
    if (!draft) {
      return { code: 'NOT_FOUND', message: `draft not found: ${req.draftId}` };
    }
    if (draft.status === 'published') {
      return {
        code: 'CONFLICT',
        message: `draft already published: ${req.draftId}`,
        draftId: draft.draftId,
        version: draft.version,
      };
    }

    const published = await this.repo.markPublished(req.draftId, this.now().toISOString());
    const receipt: PublishReceipt = {
      receiptId: this.newId(),
      idempotencyKey: req.idempotencyKey,
      resultKind: 'published',
      draftId: published.draftId,
      version: published.version,
    };
    await this.repo.saveReceipt(receipt);

    return {
      code: 'OK',
      message: 'draft published',
      receiptId: receipt.receiptId,
      idempotencyKey: receipt.idempotencyKey,
      resultKind: receipt.resultKind,
      draftId: receipt.draftId,
      version: receipt.version,
    };
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 入参校验 */
export function validatePublishDraftRequest(input: unknown):
  | { ok: true; value: PublishDraftRequest }
  | { ok: false; response: PublishDraftResponse } {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      response: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.draftId)) {
    return {
      ok: false,
      response: { code: 'INVALID_ARGUMENT', message: 'draftId is required and must be a non-empty string' },
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      response: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey is required and must be a non-empty string',
      },
    };
  }
  if (raw.operatorId !== undefined && !isNonEmptyString(raw.operatorId)) {
    return {
      ok: false,
      response: { code: 'INVALID_ARGUMENT', message: 'operatorId must be a non-empty string when provided' },
    };
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return {
      ok: false,
      response: { code: 'INVALID_ARGUMENT', message: 'remark must be a string when provided' },
    };
  }
  return {
    ok: true,
    value: {
      draftId: raw.draftId.trim(),
      idempotencyKey: raw.idempotencyKey.trim(),
      operatorId: raw.operatorId === undefined ? undefined : (raw.operatorId as string).trim(),
      remark: raw.remark as string | undefined,
    },
  };
}

/** handler：入参校验 + 编排 */
export function createPublishDraftHandler(service: PublishDraftService) {
  return async function handler(req: unknown): Promise<PublishDraftResponse> {
    const validated = validatePublishDraftRequest(req);
    if (!validated.ok) {
      return validated.response;
    }
    try {
      return await service.publish(validated.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return { code: 'CONFLICT', message: `publish failed: ${message}` };
    }
  };
}

/** 默认 handler（内存 repo），供本地运行与冒烟测试 */
export const handler = createPublishDraftHandler(new PublishDraftService(new InMemoryMoldDraftRepo()));
