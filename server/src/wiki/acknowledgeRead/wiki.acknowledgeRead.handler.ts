import { randomUUID } from 'node:crypto';

export type WikiAcknowledgeReadRequest = {
  tenantId: string;
  pageId: string;
  userId: string;
  /** Optional client-supplied idempotency key. */
  requestId?: string;
};

export type WikiAcknowledgeReadResponse = {
  ackId: string;
  tenantId: string;
  pageId: string;
  userId: string;
  readAt: string;
  /** True when the ack already existed and was returned unchanged. */
  idempotent: boolean;
};

export type WikiErrorCode =
  | 'INVALID_INPUT'
  | 'PAGE_NOT_FOUND'
  | 'CONFLICT';

export class WikiError extends Error {
  readonly code: WikiErrorCode;

  constructor(code: WikiErrorCode, message: string) {
    super(message);
    this.name = 'WikiError';
    this.code = code;
  }
}

export type WikiReadAckRow = {
  id: string;
  tenantId: string;
  pageId: string;
  userId: string;
  readAt: string;
  requestId: string | null;
};

export type WikiPageRow = {
  id: string;
  tenantId: string;
};

export interface WikiAcknowledgeReadRepo {
  findPage(tenantId: string, pageId: string): Promise<WikiPageRow | null>;
  findAckByRequestId(tenantId: string, requestId: string): Promise<WikiReadAckRow | null>;
  findAckByUserPage(tenantId: string, pageId: string, userId: string): Promise<WikiReadAckRow | null>;
  insertAck(row: WikiReadAckRow): Promise<WikiReadAckRow>;
}

export class InMemoryWikiAcknowledgeReadRepo implements WikiAcknowledgeReadRepo {
  private readonly pages = new Map<string, WikiPageRow>();
  private readonly acks = new Map<string, WikiReadAckRow>();

  seedPage(page: WikiPageRow): void {
    this.pages.set(`${page.tenantId}::${page.id}`, { ...page });
  }

  async findPage(tenantId: string, pageId: string): Promise<WikiPageRow | null> {
    const found = this.pages.get(`${tenantId}::${pageId}`);
    return found ? { ...found } : null;
  }

  async findAckByRequestId(tenantId: string, requestId: string): Promise<WikiReadAckRow | null> {
    for (const row of this.acks.values()) {
      if (row.tenantId === tenantId && row.requestId === requestId) {
        return { ...row };
      }
    }
    return null;
  }

  async findAckByUserPage(
    tenantId: string,
    pageId: string,
    userId: string,
  ): Promise<WikiReadAckRow | null> {
    const found = this.acks.get(`${tenantId}::${pageId}::${userId}`);
    return found ? { ...found } : null;
  }

  async insertAck(row: WikiReadAckRow): Promise<WikiReadAckRow> {
    const key = `${row.tenantId}::${row.pageId}::${row.userId}`;
    const existing = this.acks.get(key);
    if (existing) {
      return { ...existing };
    }
    const stored: WikiReadAckRow = { ...row };
    this.acks.set(key, stored);
    return { ...stored };
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateAcknowledgeReadRequest(
  input: unknown,
): WikiAcknowledgeReadRequest {
  if (input == null || typeof input !== 'object') {
    throw new WikiError('INVALID_INPUT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    throw new WikiError('INVALID_INPUT', 'tenantId is required');
  }
  if (!isNonEmptyString(raw.pageId)) {
    throw new WikiError('INVALID_INPUT', 'pageId is required');
  }
  if (!isNonEmptyString(raw.userId)) {
    throw new WikiError('INVALID_INPUT', 'userId is required');
  }

  const request: WikiAcknowledgeReadRequest = {
    tenantId: raw.tenantId,
    pageId: raw.pageId,
    userId: raw.userId,
  };

  if (raw.requestId !== undefined && raw.requestId !== null) {
    if (!isNonEmptyString(raw.requestId)) {
      throw new WikiError('INVALID_INPUT', 'requestId must be a non-empty string when provided');
    }
    request.requestId = raw.requestId;
  }

  return request;
}

export type WikiAcknowledgeReadDeps = {
  newId?: () => string;
  now?: () => Date;
};

export class WikiAcknowledgeReadService {
  private readonly repo: WikiAcknowledgeReadRepo;
  private readonly newId: () => string;
  private readonly now: () => Date;

  constructor(repo: WikiAcknowledgeReadRepo, deps: WikiAcknowledgeReadDeps = {}) {
    this.repo = repo;
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? (() => new Date());
  }

  async acknowledgeRead(request: WikiAcknowledgeReadRequest): Promise<WikiAcknowledgeReadResponse> {
    const page = await this.repo.findPage(request.tenantId, request.pageId);
    if (page === null) {
      throw new WikiError('PAGE_NOT_FOUND', `page ${request.pageId} not found for tenant ${request.tenantId}`);
    }

    if (request.requestId !== undefined) {
      const byRequest = await this.repo.findAckByRequestId(request.tenantId, request.requestId);
      if (byRequest !== null) {
        if (byRequest.pageId !== request.pageId || byRequest.userId !== request.userId) {
          throw new WikiError('CONFLICT', 'requestId already used for a different acknowledgement');
        }
        return toResponse(byRequest, true);
      }
    }

    const existing = await this.repo.findAckByUserPage(
      request.tenantId,
      request.pageId,
      request.userId,
    );
    if (existing !== null) {
      return toResponse(existing, true);
    }

    const row: WikiReadAckRow = {
      id: this.newId(),
      tenantId: request.tenantId,
      pageId: request.pageId,
      userId: request.userId,
      readAt: this.now().toISOString(),
      requestId: request.requestId ?? null,
    };

    const inserted = await this.repo.insertAck(row);
    const idempotent = inserted.id !== row.id;
    return toResponse(inserted, idempotent);
  }
}

function toResponse(row: WikiReadAckRow, idempotent: boolean): WikiAcknowledgeReadResponse {
  return {
    ackId: row.id,
    tenantId: row.tenantId,
    pageId: row.pageId,
    userId: row.userId,
    readAt: row.readAt,
    idempotent,
  };
}

export async function handleWikiAcknowledgeRead(
  input: unknown,
  service: WikiAcknowledgeReadService,
): Promise<WikiAcknowledgeReadResponse> {
  const request = validateAcknowledgeReadRequest(input);
  return service.acknowledgeRead(request);
}

export function createWikiAcknowledgeReadHandler(
  repo: WikiAcknowledgeReadRepo = new InMemoryWikiAcknowledgeReadRepo(),
): (input: unknown) => Promise<WikiAcknowledgeReadResponse> {
  const service = new WikiAcknowledgeReadService(repo);
  return (input: unknown) => handleWikiAcknowledgeRead(input, service);
}
