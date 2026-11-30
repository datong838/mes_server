import { randomUUID } from 'node:crypto';

export type DatasetDraftStatus = 'draft';

export interface DatasetDraft {
  id: string;
  tenantId: string;
  name: string;
  description: string | null;
  sourceType: string;
  status: DatasetDraftStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDraftInput {
  tenantId: string;
  name: string;
  description?: string | null;
  sourceType: string;
  requestId?: string;
}

export interface CreateDraftResult {
  draft: DatasetDraft;
  idempotent: boolean;
}

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'TENANT_REQUIRED'
  | 'NAME_REQUIRED'
  | 'SOURCE_TYPE_REQUIRED'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';

export class DatasetError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DatasetError';
    this.code = code;
    this.details = details;
  }
}

export interface DatasetDraftRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<DatasetDraft | null>;
  saveIdempotencyKey(tenantId: string, idempotencyKey: string, draftId: string): Promise<void>;
  insertDraft(draft: DatasetDraft): Promise<DatasetDraft>;
  findDraftById(tenantId: string, draftId: string): Promise<DatasetDraft | null>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: DatasetDraftRepo;
  clock?: Clock;
  ids?: IdGenerator;
}

const MAX_NAME_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_SOURCE_TYPE_LENGTH = 64;
const MAX_REQUEST_ID_LENGTH = 128;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateCreateDraftInput(raw: unknown): CreateDraftInput {
  if (raw == null || typeof raw !== 'object') {
    throw new DatasetError('INVALID_INPUT', 'request body must be an object');
  }

  const record = raw as Record<string, unknown>;

  const tenantId = record['tenantId'];
  if (!isNonEmptyString(tenantId)) {
    throw new DatasetError('TENANT_REQUIRED', 'tenantId is required');
  }

  const name = record['name'];
  if (!isNonEmptyString(name)) {
    throw new DatasetError('NAME_REQUIRED', 'name is required');
  }
  if (name.trim().length > MAX_NAME_LENGTH) {
    throw new DatasetError('INVALID_INPUT', `name must be at most ${MAX_NAME_LENGTH} characters`);
  }

  const sourceType = record['sourceType'];
  if (!isNonEmptyString(sourceType)) {
    throw new DatasetError('SOURCE_TYPE_REQUIRED', 'sourceType is required');
  }
  if (sourceType.trim().length > MAX_SOURCE_TYPE_LENGTH) {
    throw new DatasetError(
      'INVALID_INPUT',
      `sourceType must be at most ${MAX_SOURCE_TYPE_LENGTH} characters`,
    );
  }

  const rawDescription = record['description'];
  let description: string | null = null;
  if (rawDescription !== undefined && rawDescription !== null) {
    if (typeof rawDescription !== 'string') {
      throw new DatasetError('INVALID_INPUT', 'description must be a string or null');
    }
    if (rawDescription.length > MAX_DESCRIPTION_LENGTH) {
      throw new DatasetError(
        'INVALID_INPUT',
        `description must be at most ${MAX_DESCRIPTION_LENGTH} characters`,
      );
    }
    description = rawDescription;
  }

  const rawRequestId = record['requestId'];
  let requestId: string | undefined;
  if (rawRequestId !== undefined && rawRequestId !== null) {
    if (typeof rawRequestId !== 'string' || rawRequestId.trim().length === 0) {
      throw new DatasetError('INVALID_INPUT', 'requestId must be a non-empty string');
    }
    if (rawRequestId.length > MAX_REQUEST_ID_LENGTH) {
      throw new DatasetError(
        'INVALID_INPUT',
        `requestId must be at most ${MAX_REQUEST_ID_LENGTH} characters`,
      );
    }
    requestId = rawRequestId;
  }

  const input: CreateDraftInput = {
    tenantId: tenantId.trim(),
    name: name.trim(),
    description,
    sourceType: sourceType.trim(),
  };
  if (requestId !== undefined) {
    input.requestId = requestId;
  }
  return input;
}

export class CreateDraftService {
  private readonly repo: DatasetDraftRepo;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;

  constructor(deps: HandlerDeps) {
    this.repo = deps.repo;
    this.clock = deps.clock ?? { now: () => new Date() };
    this.ids = deps.ids ?? { next: () => randomUUID() };
  }

  async createDraft(input: CreateDraftInput): Promise<CreateDraftResult> {
    const idempotencyKey = input.requestId;

    if (idempotencyKey !== undefined) {
      const existingKey = await this.repo.findByIdempotencyKey(input.tenantId, idempotencyKey);
      if (existingKey !== null) {
        const existingDraft = await this.repo.findDraftById(input.tenantId, existingKey.id);
        if (existingDraft !== null) {
          return { draft: existingDraft, idempotent: true };
        }
      }
    }

    const now = this.clock.now();
    const timestamp = now.toISOString();
    const draft: DatasetDraft = {
      id: this.ids.next(),
      tenantId: input.tenantId,
      name: input.name,
      description: input.description ?? null,
      sourceType: input.sourceType,
      status: 'draft',
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    const saved = await this.repo.insertDraft(draft);

    if (idempotencyKey !== undefined) {
      await this.repo.saveIdempotencyKey(input.tenantId, idempotencyKey, saved.id);
    }

    return { draft: saved, idempotent: false };
  }
}

export interface HandlerResponse {
  status: number;
  body: Record<string, unknown>;
}

function errorResponse(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResponse {
  const body: Record<string, unknown> = { ok: false, error: { code, message } };
  if (details !== undefined) {
    (body['error'] as Record<string, unknown>)['details'] = details;
  }
  return { status: statusForCode(code), body };
}

function statusForCode(code: ErrorCode): number {
  switch (code) {
    case 'INVALID_INPUT':
    case 'TENANT_REQUIRED':
    case 'NAME_REQUIRED':
    case 'SOURCE_TYPE_REQUIRED':
      return 400;
    case 'CONFLICT':
      return 409;
    case 'INTERNAL_ERROR':
    default:
      return 500;
  }
}

export function createDatasetCreateDraftHandler(deps: HandlerDeps) {
  const service = new CreateDraftService(deps);

  return async function handleCreateDraft(raw: unknown): Promise<HandlerResponse> {
    let input: CreateDraftInput;
    try {
      input = validateCreateDraftInput(raw);
    } catch (err) {
      if (err instanceof DatasetError) {
        return errorResponse(err.code, err.message, err.details);
      }
      return errorResponse('INVALID_INPUT', 'invalid request body');
    }

    try {
      const result = await service.createDraft(input);
      return {
        status: result.idempotent ? 200 : 201,
        body: {
          ok: true,
          data: {
            draft: result.draft,
            idempotent: result.idempotent,
          },
        },
      };
    } catch (err) {
      if (err instanceof DatasetError) {
        return errorResponse(err.code, err.message, err.details);
      }
      const message = err instanceof Error ? err.message : 'unexpected error';
      return errorResponse('INTERNAL_ERROR', message);
    }
  };
}

export class InMemoryDatasetDraftRepo implements DatasetDraftRepo {
  private readonly drafts = new Map<string, DatasetDraft>();
  private readonly idempotency = new Map<string, string>();

  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<DatasetDraft | null> {
    const draftId = this.idempotency.get(this.key(tenantId, idempotencyKey));
    if (draftId === undefined) {
      return null;
    }
    const draft = this.drafts.get(draftId);
    return draft ?? null;
  }

  async saveIdempotencyKey(tenantId: string, idempotencyKey: string, draftId: string): Promise<void> {
    this.idempotency.set(this.key(tenantId, idempotencyKey), draftId);
  }

  async insertDraft(draft: DatasetDraft): Promise<DatasetDraft> {
    const stored: DatasetDraft = { ...draft };
    this.drafts.set(stored.id, stored);
    return { ...stored };
  }

  async findDraftById(tenantId: string, draftId: string): Promise<DatasetDraft | null> {
    const draft = this.drafts.get(draftId);
    if (draft === undefined || draft.tenantId !== tenantId) {
      return null;
    }
    return { ...draft };
  }
}
