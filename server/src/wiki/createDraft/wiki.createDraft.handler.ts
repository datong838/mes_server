import { randomUUID } from 'node:crypto';

export type WikiDraftStatus = 'draft';

export interface WikiDraft {
  id: string;
  spaceId: string;
  title: string;
  content: string;
  status: WikiDraftStatus;
  authorId: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDraftInput {
  spaceId: string;
  title: string;
  content?: string;
  authorId: string;
  requestId?: string;
}

export interface CreateDraftResult {
  draft: WikiDraft;
  created: boolean;
}

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';

export class WikiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, message: string, status: number) {
    super(message);
    this.name = 'WikiError';
    this.code = code;
    this.status = status;
  }
}

export interface DraftRepo {
  findByIdempotencyKey(key: string): Promise<WikiDraft | undefined>;
  save(draft: WikiDraft, idempotencyKey: string): Promise<void>;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly byKey = new Map<string, WikiDraft>();

  async findByIdempotencyKey(key: string): Promise<WikiDraft | undefined> {
    return this.byKey.get(key);
  }

  async save(draft: WikiDraft, idempotencyKey: string): Promise<void> {
    this.byKey.set(idempotencyKey, draft);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateCreateDraftInput(raw: unknown): CreateDraftInput {
  if (raw == null || typeof raw !== 'object') {
    throw new WikiError('INVALID_INPUT', 'request body must be an object', 400);
  }
  const obj = raw as Record<string, unknown>;

  if (!isNonEmptyString(obj.spaceId)) {
    throw new WikiError('INVALID_INPUT', 'spaceId is required', 400);
  }
  if (!isNonEmptyString(obj.title)) {
    throw new WikiError('INVALID_INPUT', 'title is required', 400);
  }
  if (!isNonEmptyString(obj.authorId)) {
    throw new WikiError('INVALID_INPUT', 'authorId is required', 400);
  }
  if (obj.content !== undefined && typeof obj.content !== 'string') {
    throw new WikiError('INVALID_INPUT', 'content must be a string', 400);
  }
  if (obj.requestId !== undefined && typeof obj.requestId !== 'string') {
    throw new WikiError('INVALID_INPUT', 'requestId must be a string', 400);
  }

  const input: CreateDraftInput = {
    spaceId: obj.spaceId,
    title: obj.title,
    authorId: obj.authorId,
  };
  if (typeof obj.content === 'string') {
    input.content = obj.content;
  }
  if (typeof obj.requestId === 'string' && obj.requestId.trim().length > 0) {
    input.requestId = obj.requestId;
  }
  return input;
}

export interface ServiceDeps {
  newId?: () => string;
  now?: () => string;
}

export class WikiCreateDraftService {
  private readonly repo: DraftRepo;
  private readonly newId: () => string;
  private readonly now: () => string;

  constructor(repo: DraftRepo, deps: ServiceDeps = {}) {
    this.repo = repo;
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  async createDraft(input: CreateDraftInput): Promise<CreateDraftResult> {
    const idempotencyKey = input.requestId ?? `${input.authorId}:${input.spaceId}:${input.title}`;

    const existing = await this.repo.findByIdempotencyKey(idempotencyKey);
    if (existing !== undefined) {
      return { draft: existing, created: false };
    }

    const timestamp = this.now();
    const draft: WikiDraft = {
      id: this.newId(),
      spaceId: input.spaceId,
      title: input.title,
      content: input.content ?? '',
      status: 'draft',
      authorId: input.authorId,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    await this.repo.save(draft, idempotencyKey);
    return { draft, created: true };
  }
}

export interface HandlerResponse {
  status: number;
  body: Record<string, unknown>;
}

export class WikiCreateDraftHandler {
  private readonly service: WikiCreateDraftService;

  constructor(service: WikiCreateDraftService) {
    this.service = service;
  }

  async handle(raw: unknown): Promise<HandlerResponse> {
    try {
      const input = validateCreateDraftInput(raw);
      const result = await this.service.createDraft(input);
      return {
        status: result.created ? 201 : 200,
        body: {
          ok: true,
          created: result.created,
          draft: result.draft as unknown as Record<string, unknown>,
        },
      };
    } catch (err) {
      if (err instanceof WikiError) {
        return {
          status: err.status,
          body: { ok: false, code: err.code, message: err.message },
        };
      }
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        status: 500,
        body: { ok: false, code: 'INTERNAL_ERROR', message },
      };
    }
  }
}

export function createWikiCreateDraftHandler(
  repo: DraftRepo = new InMemoryDraftRepo(),
): WikiCreateDraftHandler {
  return new WikiCreateDraftHandler(new WikiCreateDraftService(repo));
}
