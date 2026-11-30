import { randomUUID } from 'node:crypto';

export type ApiErrorCode =
  | 'INVALID_INPUT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_ALREADY_ACCEPTED'
  | 'DRAFT_REJECTED'
  | 'SPACE_MISMATCH'
  | 'INTERNAL_ERROR';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface ApiResult<T> {
  ok: boolean;
  data?: T;
  error?: ApiError;
}

export interface ExtractedDraftRecord {
  draftId: string;
  wikiSpaceId: string;
  title: string;
  content: string;
  sourceRef: string;
  status: 'pending' | 'accepted' | 'rejected';
  acceptedPageId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WikiPageRecord {
  pageId: string;
  wikiSpaceId: string;
  title: string;
  content: string;
  sourceDraftId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface AcceptExtractedDraftRequest {
  draftId: string;
  wikiSpaceId: string;
  /** 幂等键：同一 idempotencyKey 重复提交返回同一结果 */
  idempotencyKey: string;
  /** 可选：覆盖草稿标题 */
  title?: string;
  /** 可选：覆盖草稿正文 */
  content?: string;
}

export interface AcceptExtractedDraftResponse {
  pageId: string;
  draftId: string;
  wikiSpaceId: string;
  version: number;
  acceptedAt: string;
  idempotentReplay: boolean;
}

export interface WikiAcceptRepo {
  getDraft(draftId: string): Promise<ExtractedDraftRecord | null>;
  findIdempotentResult(
    idempotencyKey: string,
  ): Promise<AcceptExtractedDraftResponse | null>;
  saveIdempotentResult(
    idempotencyKey: string,
    response: AcceptExtractedDraftResponse,
  ): Promise<void>;
  markDraftAccepted(
    draftId: string,
    pageId: string,
    now: string,
  ): Promise<void>;
  insertPage(page: WikiPageRecord): Promise<void>;
}

export class InMemoryWikiAcceptRepo implements WikiAcceptRepo {
  private readonly drafts = new Map<string, ExtractedDraftRecord>();
  private readonly pages = new Map<string, WikiPageRecord>();
  private readonly idempotent = new Map<string, AcceptExtractedDraftResponse>();

  constructor(seedDrafts: ExtractedDraftRecord[] = []) {
    for (const draft of seedDrafts) {
      this.drafts.set(draft.draftId, { ...draft });
    }
  }

  async getDraft(draftId: string): Promise<ExtractedDraftRecord | null> {
    const found = this.drafts.get(draftId);
    return found ? { ...found } : null;
  }

  async findIdempotentResult(
    idempotencyKey: string,
  ): Promise<AcceptExtractedDraftResponse | null> {
    const found = this.idempotent.get(idempotencyKey);
    return found ? { ...found } : null;
  }

  async saveIdempotentResult(
    idempotencyKey: string,
    response: AcceptExtractedDraftResponse,
  ): Promise<void> {
    this.idempotent.set(idempotencyKey, { ...response });
  }

  async markDraftAccepted(
    draftId: string,
    pageId: string,
    now: string,
  ): Promise<void> {
    const draft = this.drafts.get(draftId);
    if (!draft) {
      return;
    }
    this.drafts.set(draftId, {
      ...draft,
      status: 'accepted',
      acceptedPageId: pageId,
      updatedAt: now,
    });
  }

  async insertPage(page: WikiPageRecord): Promise<void> {
    this.pages.set(page.pageId, { ...page });
  }

  /** 测试辅助：读取已写入的页面 */
  peekPage(pageId: string): WikiPageRecord | null {
    const found = this.pages.get(pageId);
    return found ? { ...found } : null;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(
  code: ApiErrorCode,
  message: string,
  details?: Record<string, unknown>,
): ApiResult<AcceptExtractedDraftResponse> {
  const error: ApiError = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { ok: false, error };
}

function validate(
  rawInput: unknown,
): ApiResult<AcceptExtractedDraftResponse> | AcceptExtractedDraftRequest {
  if (rawInput == null || typeof rawInput !== 'object') {
    return fail('INVALID_INPUT', 'request body must be an object');
  }
  const input = rawInput as Record<string, unknown>;

  if (!isNonEmptyString(input.draftId)) {
    return fail('INVALID_INPUT', 'draftId is required and must be a non-empty string', {
      field: 'draftId',
    });
  }
  if (!isNonEmptyString(input.wikiSpaceId)) {
    return fail(
      'INVALID_INPUT',
      'wikiSpaceId is required and must be a non-empty string',
      { field: 'wikiSpaceId' },
    );
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    return fail(
      'INVALID_INPUT',
      'idempotencyKey is required and must be a non-empty string',
      { field: 'idempotencyKey' },
    );
  }
  if (input.title !== undefined && typeof input.title !== 'string') {
    return fail('INVALID_INPUT', 'title must be a string when provided', {
      field: 'title',
    });
  }
  if (input.content !== undefined && typeof input.content !== 'string') {
    return fail('INVALID_INPUT', 'content must be a string when provided', {
      field: 'content',
    });
  }

  const validated: AcceptExtractedDraftRequest = {
    draftId: input.draftId,
    wikiSpaceId: input.wikiSpaceId,
    idempotencyKey: input.idempotencyKey,
  };
  if (typeof input.title === 'string') {
    validated.title = input.title;
  }
  if (typeof input.content === 'string') {
    validated.content = input.content;
  }
  return validated;
}

export async function handleAcceptExtractedDraft(
  rawInput: unknown,
  repo: WikiAcceptRepo,
  now: () => string = () => new Date().toISOString(),
  newId: () => string = () => randomUUID(),
): Promise<ApiResult<AcceptExtractedDraftResponse>> {
  const validated = validate(rawInput);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as ApiResult<AcceptExtractedDraftResponse>;
  }
  const req = validated as AcceptExtractedDraftRequest;

  try {
    const replay = await repo.findIdempotentResult(req.idempotencyKey);
    if (replay) {
      return {
        ok: true,
        data: { ...replay, idempotentReplay: true },
      };
    }

    const draft = await repo.getDraft(req.draftId);
    if (!draft) {
      return fail('DRAFT_NOT_FOUND', `draft ${req.draftId} not found`, {
        draftId: req.draftId,
      });
    }
    if (draft.wikiSpaceId !== req.wikiSpaceId) {
      return fail(
        'SPACE_MISMATCH',
        'draft does not belong to the given wikiSpaceId',
        { draftId: req.draftId, wikiSpaceId: req.wikiSpaceId },
      );
    }
    if (draft.status === 'rejected') {
      return fail('DRAFT_REJECTED', 'draft has been rejected and cannot be accepted', {
        draftId: req.draftId,
      });
    }
    if (draft.status === 'accepted') {
      return fail(
        'DRAFT_ALREADY_ACCEPTED',
        'draft has already been accepted',
        { draftId: req.draftId, acceptedPageId: draft.acceptedPageId },
      );
    }

    const acceptedAt = now();
    const pageId = newId();
    const title =
      req.title !== undefined && req.title.trim().length > 0
        ? req.title
        : draft.title;
    const content = req.content !== undefined ? req.content : draft.content;

    const page: WikiPageRecord = {
      pageId,
      wikiSpaceId: draft.wikiSpaceId,
      title,
      content,
      sourceDraftId: draft.draftId,
      version: 1,
      createdAt: acceptedAt,
      updatedAt: acceptedAt,
    };

    await repo.insertPage(page);
    await repo.markDraftAccepted(draft.draftId, pageId, acceptedAt);

    const response: AcceptExtractedDraftResponse = {
      pageId,
      draftId: draft.draftId,
      wikiSpaceId: draft.wikiSpaceId,
      version: page.version,
      acceptedAt,
      idempotentReplay: false,
    };

    await repo.saveIdempotentResult(req.idempotencyKey, response);

    return { ok: true, data: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL_ERROR', message);
  }
}

export default handleAcceptExtractedDraft;
