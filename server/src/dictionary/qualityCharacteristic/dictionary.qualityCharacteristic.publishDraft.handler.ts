import { randomUUID } from 'node:crypto';

/**
 * dictionary.qualityCharacteristic.publishDraft
 *
 * 发布一条质量特性（QualityCharacteristic）草稿。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问，内存实现）。
 * 错误码：
 *   INVALID_ARGUMENT  入参非法
 *   NOT_FOUND         草稿不存在
 *   CONFLICT          状态不允许发布 / 幂等键冲突
 *   INTERNAL          未预期错误
 */

export type ResultKind = 'published' | 'already_published';

export interface PublishDraftRequest {
  /** 草稿 ID */
  draftId: string;
  /** 幂等键，客户端生成，重复提交必须返回同一回执 */
  idempotencyKey: string;
  /** 操作人 */
  operatorId: string;
  /** 可选：发布备注 */
  comment?: string;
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
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export type DraftStatus = 'draft' | 'published' | 'archived';

export interface QualityCharacteristicDraftRecord {
  id: string;
  code: string;
  name: string;
  status: DraftStatus;
  version: number;
  publishedAt: string | null;
  updatedAt: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  resultKind: ResultKind;
  version: number;
  publishedAt: string;
}

export interface QualityCharacteristicRepo {
  findDraftById(id: string): Promise<QualityCharacteristicDraftRecord | null>;
  saveDraft(record: QualityCharacteristicDraftRecord): Promise<void>;
  findReceiptByIdempotencyKey(key: string): Promise<ReceiptRecord | null>;
  saveReceipt(receipt: ReceiptRecord): Promise<void>;
}

export class InMemoryQualityCharacteristicRepo implements QualityCharacteristicRepo {
  private readonly drafts = new Map<string, QualityCharacteristicDraftRecord>();
  private readonly receipts = new Map<string, ReceiptRecord>();

  constructor(seed: QualityCharacteristicDraftRecord[] = []) {
    for (const record of seed) {
      this.drafts.set(record.id, { ...record });
    }
  }

  async findDraftById(id: string): Promise<QualityCharacteristicDraftRecord | null> {
    const found = this.drafts.get(id);
    return found ? { ...found } : null;
  }

  async saveDraft(record: QualityCharacteristicDraftRecord): Promise<void> {
    this.drafts.set(record.id, { ...record });
  }

  async findReceiptByIdempotencyKey(key: string): Promise<ReceiptRecord | null> {
    const found = this.receipts.get(key);
    return found ? { ...found } : null;
  }

  async saveReceipt(receipt: ReceiptRecord): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, { ...receipt });
  }
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

export interface PublishDraftServiceDeps {
  repo: QualityCharacteristicRepo;
  clock?: Clock;
  generateReceiptId?: () => string;
}

export class PublishDraftService {
  private readonly repo: QualityCharacteristicRepo;
  private readonly clock: Clock;
  private readonly generateReceiptId: () => string;

  constructor(deps: PublishDraftServiceDeps) {
    this.repo = deps.repo;
    this.clock = deps.clock ?? systemClock;
    this.generateReceiptId = deps.generateReceiptId ?? (() => randomUUID());
  }

  async publish(req: PublishDraftRequest): Promise<HandlerResult<PublishDraftResponse>> {
    // 幂等：同一 idempotencyKey 直接返回既有回执
    const existingReceipt = await this.repo.findReceiptByIdempotencyKey(req.idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.draftId !== req.draftId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'idempotencyKey 已被其他草稿使用',
            details: { idempotencyKey: req.idempotencyKey, draftId: existingReceipt.draftId },
          },
        };
      }
      return {
        ok: true,
        data: {
          receiptId: existingReceipt.receiptId,
          idempotencyKey: existingReceipt.idempotencyKey,
          resultKind: existingReceipt.resultKind,
          draftId: existingReceipt.draftId,
          version: existingReceipt.version,
          publishedAt: existingReceipt.publishedAt,
        },
      };
    }

    const draft = await this.repo.findDraftById(req.draftId);
    if (!draft) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: '质量特性草稿不存在',
          details: { draftId: req.draftId },
        },
      };
    }

    if (draft.status === 'archived') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: '已归档的草稿不可发布',
          details: { draftId: draft.id, status: draft.status },
        },
      };
    }

    const nowIso = this.clock.now().toISOString();
    const resultKind: ResultKind = draft.status === 'published' ? 'already_published' : 'published';

    let version = draft.version;
    let publishedAt = draft.publishedAt;

    if (resultKind === 'published') {
      version = draft.version + 1;
      publishedAt = nowIso;
      await this.repo.saveDraft({
        ...draft,
        status: 'published',
        version,
        publishedAt,
        updatedAt: nowIso,
      });
    }

    const receipt: ReceiptRecord = {
      receiptId: this.generateReceiptId(),
      idempotencyKey: req.idempotencyKey,
      draftId: draft.id,
      resultKind,
      version,
      publishedAt: publishedAt ?? nowIso,
    };
    await this.repo.saveReceipt(receipt);

    return {
      ok: true,
      data: {
        receiptId: receipt.receiptId,
        idempotencyKey: receipt.idempotencyKey,
        resultKind: receipt.resultKind,
        draftId: receipt.draftId,
        version: receipt.version,
        publishedAt: receipt.publishedAt,
      },
    };
  }
}

/* ------------------------------------------------------------------ */
/* handler 层：入参校验 + 编排                                          */
/* ------------------------------------------------------------------ */

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validatePublishDraftRequest(
  raw: unknown,
): HandlerResult<PublishDraftRequest> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: '请求体必须是对象' },
    };
  }

  const input = raw as Record<string, unknown>;
  const issues: Record<string, string> = {};

  if (!isNonEmptyString(input.draftId)) {
    issues.draftId = 'draftId 必须为非空字符串';
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    issues.idempotencyKey = 'idempotencyKey 必须为非空字符串';
  }
  if (!isNonEmptyString(input.operatorId)) {
    issues.operatorId = 'operatorId 必须为非空字符串';
  }
  if (input.comment !== undefined && typeof input.comment !== 'string') {
    issues.comment = 'comment 必须为字符串';
  }

  if (Object.keys(issues).length > 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: '入参校验失败', details: issues },
    };
  }

  const req: PublishDraftRequest = {
    draftId: (input.draftId as string).trim(),
    idempotencyKey: (input.idempotencyKey as string).trim(),
    operatorId: (input.operatorId as string).trim(),
  };
  if (typeof input.comment === 'string') {
    req.comment = input.comment;
  }
  return { ok: true, data: req };
}

export interface PublishDraftHandlerDeps {
  service: PublishDraftService;
}

export type PublishDraftHandler = (
  raw: unknown,
) => Promise<HandlerResult<PublishDraftResponse>>;

export function createPublishDraftHandler(deps: PublishDraftHandlerDeps): PublishDraftHandler {
  return async (raw: unknown): Promise<HandlerResult<PublishDraftResponse>> => {
    const validated = validatePublishDraftRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await deps.service.publish(validated.data);
    } catch (err) {
      const message = err instanceof Error ? err.message : '未知错误';
      return {
        ok: false,
        error: { code: 'INTERNAL', message: `发布草稿失败: ${message}` },
      };
    }
  };
}

/** 默认 handler：使用内存 repo，便于本地联调与测试。 */
export function createDefaultPublishDraftHandler(
  seed: QualityCharacteristicDraftRecord[] = [],
): PublishDraftHandler {
  const repo = new InMemoryQualityCharacteristicRepo(seed);
  const service = new PublishDraftService({ repo });
  return createPublishDraftHandler({ service });
}

export const handler: PublishDraftHandler = createDefaultPublishDraftHandler();
