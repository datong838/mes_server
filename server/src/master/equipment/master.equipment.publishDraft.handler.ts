import { randomUUID } from 'node:crypto';

export type PublishDraftStatus = 'draft' | 'published' | 'archived';

export interface DraftRecord {
  id: string;
  equipmentCode: string;
  name: string;
  status: PublishDraftStatus;
  version: number;
  publishedAt: string | null;
  updatedAt: string;
}

export interface PublishDraftRequest {
  draftId: string;
  idempotencyKey: string;
  operator?: string;
  note?: string;
}

export interface PublishReceipt {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'published' | 'already_published';
  draftId: string;
  version: number;
  publishedAt: string;
}

export interface PublishDraftResponse {
  ok: true;
  data: PublishReceipt;
}

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_ARCHIVED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ErrorResponse {
  ok: false;
  error: {
    code: ErrorCode;
    message: string;
  };
}

export type HandlerResponse = PublishDraftResponse | ErrorResponse;

export interface EquipmentDraftRepo {
  findById(id: string): Promise<DraftRecord | null>;
  save(record: DraftRecord): Promise<DraftRecord>;
  findReceiptByIdempotencyKey(key: string): Promise<PublishReceipt | null>;
  saveReceipt(key: string, receipt: PublishReceipt): Promise<void>;
}

export class InMemoryEquipmentDraftRepo implements EquipmentDraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly receipts = new Map<string, PublishReceipt>();

  constructor(seed: DraftRecord[] = []) {
    for (const record of seed) {
      this.drafts.set(record.id, { ...record });
    }
  }

  async findById(id: string): Promise<DraftRecord | null> {
    const found = this.drafts.get(id);
    return found ? { ...found } : null;
  }

  async save(record: DraftRecord): Promise<DraftRecord> {
    this.drafts.set(record.id, { ...record });
    return { ...record };
  }

  async findReceiptByIdempotencyKey(key: string): Promise<PublishReceipt | null> {
    const found = this.receipts.get(key);
    return found ? { ...found } : null;
  }

  async saveReceipt(key: string, receipt: PublishReceipt): Promise<void> {
    this.receipts.set(key, { ...receipt });
  }
}

export interface PublishDraftDeps {
  repo: EquipmentDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export type ValidatedPublishDraftRequest = PublishDraftRequest;

export function validatePublishDraftRequest(
  input: unknown,
): HandlerResponse | ValidatedPublishDraftRequest {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const draftId = raw['draftId'];
  const idempotencyKey = raw['idempotencyKey'];
  const operator = raw['operator'];
  const note = raw['note'];

  if (typeof draftId !== 'string' || draftId.trim().length === 0) {
    return {
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'draftId is required' },
    };
  }
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
    return {
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'idempotencyKey is required' },
    };
  }
  if (operator !== undefined && typeof operator !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'operator must be a string' },
    };
  }
  if (note !== undefined && typeof note !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'note must be a string' },
    };
  }

  const validated: ValidatedPublishDraftRequest = {
    draftId: draftId.trim(),
    idempotencyKey: idempotencyKey.trim(),
  };
  if (typeof operator === 'string') {
    validated.operator = operator;
  }
  if (typeof note === 'string') {
    validated.note = note;
  }
  return validated;
}

export class PublishDraftService {
  private readonly repo: EquipmentDraftRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: PublishDraftDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  async publish(request: PublishDraftRequest): Promise<HandlerResponse> {
    const existingReceipt = await this.repo.findReceiptByIdempotencyKey(
      request.idempotencyKey,
    );
    if (existingReceipt) {
      if (existingReceipt.draftId !== request.draftId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for another draft',
          },
        };
      }
      return { ok: true, data: { ...existingReceipt } };
    }

    const draft = await this.repo.findById(request.draftId);
    if (!draft) {
      return {
        ok: false,
        error: { code: 'DRAFT_NOT_FOUND', message: 'draft not found' },
      };
    }
    if (draft.status === 'archived') {
      return {
        ok: false,
        error: { code: 'DRAFT_ARCHIVED', message: 'archived draft cannot be published' },
      };
    }

    const timestamp = this.now().toISOString();
    const alreadyPublished = draft.status === 'published';
    const nextVersion = alreadyPublished ? draft.version : draft.version + 1;

    const updated: DraftRecord = {
      ...draft,
      status: 'published',
      version: nextVersion,
      publishedAt: draft.publishedAt ?? timestamp,
      updatedAt: timestamp,
    };
    await this.repo.save(updated);

    const receipt: PublishReceipt = {
      receiptId: this.newId(),
      idempotencyKey: request.idempotencyKey,
      resultKind: alreadyPublished ? 'already_published' : 'published',
      draftId: updated.id,
      version: updated.version,
      publishedAt: updated.publishedAt ?? timestamp,
    };
    await this.repo.saveReceipt(request.idempotencyKey, receipt);

    return { ok: true, data: receipt };
  }
}

export function createPublishDraftHandler(deps: PublishDraftDeps) {
  const service = new PublishDraftService(deps);
  return async function publishDraftHandler(input: unknown): Promise<HandlerResponse> {
    const validated = validatePublishDraftRequest(input);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as ErrorResponse;
    }
    try {
      return await service.publish(validated as ValidatedPublishDraftRequest);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message },
      };
    }
  };
}

const defaultRepo = new InMemoryEquipmentDraftRepo();

export const handler = createPublishDraftHandler({ repo: defaultRepo });
