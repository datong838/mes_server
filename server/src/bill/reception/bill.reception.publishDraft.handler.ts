import { createHash } from 'node:crypto';

/**
 * bill.reception.publishDraft
 *
 * 发布一张已存在的收货草稿（reception draft）。
 * 上游依赖 T-bill.reception.createDraft 产出的草稿（receiptId）。
 *
 * 分层（合并在本文件内）：
 *  - handler: 入参校验 + 编排 + 错误码
 *  - service: 业务规则（状态机、幂等）
 *  - repo: 数据访问（内存实现，可替换）
 */

export type ResultKind = 'published' | 'already_published';

export interface PublishDraftRequest {
  /** 草稿回执 ID（来自 createDraft） */
  receiptId: string;
  /** 幂等键，客户端生成；重复提交返回同一结果 */
  idempotencyKey: string;
  /** 操作人 */
  operatorId: string;
  /** 可选备注 */
  remark?: string;
}

export interface PublishDraftResponse {
  ok: boolean;
  code: string;
  message: string;
  receiptId?: string;
  idempotencyKey?: string;
  resultKind?: ResultKind;
  publishedAt?: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'IDEMPOTENCY_MISMATCH'
  | 'INTERNAL';

interface DraftRecord {
  receiptId: string;
  status: 'draft' | 'published';
  publishedAt?: string;
  publishIdempotencyKey?: string;
  lines: number;
}

interface IdempotencyRecord {
  key: string;
  requestHash: string;
  response: PublishDraftResponse;
}

/** repo: 内存数据访问层 */
export class ReceptionDraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  seedDraft(receiptId: string, lines = 1): void {
    this.drafts.set(receiptId, { receiptId, status: 'draft', lines });
  }

  findDraft(receiptId: string): DraftRecord | undefined {
    return this.drafts.get(receiptId);
  }

  saveDraft(record: DraftRecord): void {
    this.drafts.set(record.receiptId, record);
  }

  findIdempotency(key: string): IdempotencyRecord | undefined {
    return this.idempotency.get(key);
  }

  saveIdempotency(record: IdempotencyRecord): void {
    this.idempotency.set(record.key, record);
  }
}

const defaultRepo = new ReceptionDraftRepo();

export function getDefaultRepo(): ReceptionDraftRepo {
  return defaultRepo;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function hashRequest(req: PublishDraftRequest): string {
  const canonical = JSON.stringify({
    receiptId: req.receiptId,
    idempotencyKey: req.idempotencyKey,
    operatorId: req.operatorId,
    remark: req.remark ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function fail(code: ErrorCode, message: string): PublishDraftResponse {
  return { ok: false, code, message };
}

/** service: 业务逻辑 */
export function publishDraft(
  repo: ReceptionDraftRepo,
  req: PublishDraftRequest,
  now: () => Date = () => new Date(),
): PublishDraftResponse {
  const requestHash = hashRequest(req);

  // 幂等：同一 key 重复提交
  const existing = repo.findIdempotency(req.idempotencyKey);
  if (existing) {
    if (existing.requestHash !== requestHash) {
      return fail(
        'IDEMPOTENCY_MISMATCH',
        'idempotencyKey 已被不同请求内容使用',
      );
    }
    return { ...existing.response };
  }

  const draft = repo.findDraft(req.receiptId);
  if (!draft) {
    return fail('NOT_FOUND', `草稿不存在: ${req.receiptId}`);
  }

  if (draft.status === 'published') {
    // 已发布但幂等键不同：状态冲突
    const resp = fail('CONFLICT_STATE', '草稿已发布，不可重复发布');
    repo.saveIdempotency({ key: req.idempotencyKey, requestHash, response: resp });
    return resp;
  }

  if (draft.lines <= 0) {
    const resp = fail('CONFLICT_STATE', '草稿无明细行，无法发布');
    repo.saveIdempotency({ key: req.idempotencyKey, requestHash, response: resp });
    return resp;
  }

  const publishedAt = now().toISOString();
  repo.saveDraft({
    ...draft,
    status: 'published',
    publishedAt,
    publishIdempotencyKey: req.idempotencyKey,
  });

  const resp: PublishDraftResponse = {
    ok: true,
    code: 'OK',
    message: '发布成功',
    receiptId: draft.receiptId,
    idempotencyKey: req.idempotencyKey,
    resultKind: 'published',
    publishedAt,
  };
  repo.saveIdempotency({ key: req.idempotencyKey, requestHash, response: resp });
  return resp;
}

/** handler: 入参校验 + 编排 */
export function handler(
  raw: unknown,
  repo: ReceptionDraftRepo = defaultRepo,
): PublishDraftResponse {
  if (typeof raw !== 'object' || raw === null) {
    return fail('INVALID_ARGUMENT', '请求体必须为对象');
  }
  const body = raw as Record<string, unknown>;

  if (!isNonEmptyString(body.receiptId)) {
    return fail('INVALID_ARGUMENT', 'receiptId 必须为非空字符串');
  }
  if (!isNonEmptyString(body.idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey 必须为非空字符串');
  }
  if (!isNonEmptyString(body.operatorId)) {
    return fail('INVALID_ARGUMENT', 'operatorId 必须为非空字符串');
  }
  if (body.remark !== undefined && typeof body.remark !== 'string') {
    return fail('INVALID_ARGUMENT', 'remark 必须为字符串');
  }

  const req: PublishDraftRequest = {
    receiptId: body.receiptId,
    idempotencyKey: body.idempotencyKey,
    operatorId: body.operatorId,
    remark: body.remark as string | undefined,
  };

  try {
    return publishDraft(repo, req);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return fail('INTERNAL', `发布失败: ${message}`);
  }
}

export default handler;
