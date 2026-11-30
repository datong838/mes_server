import { randomUUID } from 'node:crypto';

/**
 * master.team.publishDraft
 *
 * 发布团队草稿：把 createDraft 产出的草稿置为已发布状态。
 * 分层：handler（校验+编排） / service（业务规则） / repo（内存数据访问）。
 * 幂等：同一 idempotencyKey 重复提交返回首次回执，resultKind = 'IDEMPOTENT_REPLAY'。
 */

export type ResultKind = 'PUBLISHED' | 'IDEMPOTENT_REPLAY';

export interface PublishDraftRequest {
  /** 草稿 ID（createDraft 回执中的 id） */
  draftId: string;
  /** 幂等键，客户端生成，非空 */
  idempotencyKey: string;
  /** 操作人 */
  operatorId: string;
  /** 可选备注 */
  remark?: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  status: 'PUBLISHED';
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_ALREADY_PUBLISHED';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

/* ------------------------------------------------------------------ */
/* repo 层：内存数据访问                                                */
/* ------------------------------------------------------------------ */

export interface DraftRecord {
  id: string;
  teamId: string;
  title: string;
  status: 'DRAFT' | 'PUBLISHED';
  publishedAt: string | null;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  resultKind: ResultKind;
  publishedAt: string;
}

export interface DraftRepo {
  findById(id: string): DraftRecord | undefined;
  save(draft: DraftRecord): void;
  findReceiptByIdempotencyKey(key: string): ReceiptRecord | undefined;
  saveReceipt(receipt: ReceiptRecord): void;
}

export function createInMemoryDraftRepo(seed: DraftRecord[] = []): DraftRepo {
  const drafts = new Map<string, DraftRecord>();
  for (const d of seed) {
    drafts.set(d.id, { ...d });
  }
  const receipts = new Map<string, ReceiptRecord>();
  return {
    findById(id: string): DraftRecord | undefined {
      const found = drafts.get(id);
      return found ? { ...found } : undefined;
    },
    save(draft: DraftRecord): void {
      drafts.set(draft.id, { ...draft });
    },
    findReceiptByIdempotencyKey(key: string): ReceiptRecord | undefined {
      const found = receipts.get(key);
      return found ? { ...found } : undefined;
    },
    saveReceipt(receipt: ReceiptRecord): void {
      receipts.set(receipt.idempotencyKey, { ...receipt });
    },
  };
}

/* ------------------------------------------------------------------ */
/* 输入校验                                                            */
/* ------------------------------------------------------------------ */

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(raw: unknown): HandlerResult<PublishDraftRequest> {
  if (typeof raw !== 'object' || raw === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const body = raw as Record<string, unknown>;
  const missing: string[] = [];
  if (!isNonEmptyString(body['draftId'])) missing.push('draftId');
  if (!isNonEmptyString(body['idempotencyKey'])) missing.push('idempotencyKey');
  if (!isNonEmptyString(body['operatorId'])) missing.push('operatorId');
  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `missing or invalid fields: ${missing.join(', ')}`,
        details: { fields: missing },
      },
    };
  }
  const remark = body['remark'];
  if (remark !== undefined && typeof remark !== 'string') {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'remark must be a string when provided',
        details: { fields: ['remark'] },
      },
    };
  }
  const req: PublishDraftRequest = {
    draftId: (body['draftId'] as string).trim(),
    idempotencyKey: (body['idempotencyKey'] as string).trim(),
    operatorId: (body['operatorId'] as string).trim(),
  };
  if (typeof remark === 'string') {
    req.remark = remark;
  }
  return { ok: true, value: req };
}

/* ------------------------------------------------------------------ */
/* service 层：业务规则                                                */
/* ------------------------------------------------------------------ */

export interface PublishDraftDeps {
  repo: DraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export function publishDraft(
  req: PublishDraftRequest,
  deps: PublishDraftDeps,
): HandlerResult<PublishDraftResponse> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());
  const { repo } = deps;

  // 幂等：先查回执
  const existing = repo.findReceiptByIdempotencyKey(req.idempotencyKey);
  if (existing) {
    return {
      ok: true,
      value: {
        receiptId: existing.receiptId,
        idempotencyKey: existing.idempotencyKey,
        resultKind: 'IDEMPOTENT_REPLAY',
        draftId: existing.draftId,
        status: 'PUBLISHED',
        publishedAt: existing.publishedAt,
      },
    };
  }

  const draft = repo.findById(req.draftId);
  if (!draft) {
    return {
      ok: false,
      error: {
        code: 'DRAFT_NOT_FOUND',
        message: `draft not found: ${req.draftId}`,
        details: { draftId: req.draftId },
      },
    };
  }

  if (draft.status === 'PUBLISHED') {
    return {
      ok: false,
      error: {
        code: 'DRAFT_ALREADY_PUBLISHED',
        message: `draft already published: ${req.draftId}`,
        details: { draftId: req.draftId, publishedAt: draft.publishedAt },
      },
    };
  }

  const publishedAt = now().toISOString();
  const updated: DraftRecord = { ...draft, status: 'PUBLISHED', publishedAt };
  repo.save(updated);

  const receipt: ReceiptRecord = {
    receiptId: newId(),
    idempotencyKey: req.idempotencyKey,
    draftId: req.draftId,
    resultKind: 'PUBLISHED',
    publishedAt,
  };
  repo.saveReceipt(receipt);

  return {
    ok: true,
    value: {
      receiptId: receipt.receiptId,
      idempotencyKey: receipt.idempotencyKey,
      resultKind: 'PUBLISHED',
      draftId: req.draftId,
      status: 'PUBLISHED',
      publishedAt,
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler 层：入参校验 + 编排                                         */
/* ------------------------------------------------------------------ */

export interface PublishDraftHandlerOptions {
  repo?: DraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export function createPublishDraftHandler(
  options: PublishDraftHandlerOptions = {},
): (req: unknown) => HandlerResult<PublishDraftResponse> {
  const repo = options.repo ?? createInMemoryDraftRepo();
  const deps: PublishDraftDeps = { repo };
  if (options.now) deps.now = options.now;
  if (options.newId) deps.newId = options.newId;

  return function handler(req: unknown): HandlerResult<PublishDraftResponse> {
    const validated = validateRequest(req);
    if (!validated.ok) return validated;
    return publishDraft(validated.value, deps);
  };
}

/** 默认 handler（进程内单例 repo，便于直接调用） */
export const handler = createPublishDraftHandler();

export default handler;
