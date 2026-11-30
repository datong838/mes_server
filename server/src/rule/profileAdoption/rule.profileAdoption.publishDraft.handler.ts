import { randomUUID } from 'node:crypto';

export type ResultKind = 'created' | 'published' | 'rejected';

export interface DraftRecord {
  draftId: string;
  tenantId: string;
  profileId: string;
  status: 'draft' | 'published';
  version: number;
  payload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface PublishReceipt {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  publishedAt: string;
}

export interface PublishDraftRequest {
  tenantId: string;
  draftId: string;
  idempotencyKey: string;
  expectedVersion?: number;
  operatorId?: string;
}

export interface PublishDraftResponse {
  ok: boolean;
  code: PublishDraftErrorCode | 'OK';
  message: string;
  receipt?: PublishReceipt;
}

export type PublishDraftErrorCode =
  | 'INVALID_REQUEST'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'ALREADY_PUBLISHED'
  | 'INTERNAL_ERROR';

export interface DraftRepo {
  findById(tenantId: string, draftId: string): DraftRecord | undefined;
  save(record: DraftRecord): void;
}

export interface ReceiptRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): PublishReceipt | undefined;
  save(tenantId: string, receipt: PublishReceipt): void;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly store = new Map<string, DraftRecord>();

  private key(tenantId: string, draftId: string): string {
    return `${tenantId}::${draftId}`;
  }

  findById(tenantId: string, draftId: string): DraftRecord | undefined {
    const found = this.store.get(this.key(tenantId, draftId));
    return found === undefined ? undefined : { ...found, payload: { ...found.payload } };
  }

  save(record: DraftRecord): void {
    this.store.set(this.key(record.tenantId, record.draftId), {
      ...record,
      payload: { ...record.payload },
    });
  }
}

export class InMemoryReceiptRepo implements ReceiptRepo {
  private readonly store = new Map<string, PublishReceipt>();

  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): PublishReceipt | undefined {
    const found = this.store.get(this.key(tenantId, idempotencyKey));
    return found === undefined ? undefined : { ...found };
  }

  save(tenantId: string, receipt: PublishReceipt): void {
    this.store.set(this.key(tenantId, receipt.idempotencyKey), { ...receipt });
  }
}

export interface PublishDraftDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  now?: () => Date;
  newReceiptId?: (seed: string) => string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}

export class PublishDraftService {
  private readonly draftRepo: DraftRepo;
  private readonly receiptRepo: ReceiptRepo;
  private readonly now: () => Date;
  private readonly newReceiptId: (seed: string) => string;

  constructor(deps: PublishDraftDeps) {
    this.draftRepo = deps.draftRepo;
    this.receiptRepo = deps.receiptRepo;
    this.now = deps.now ?? (() => new Date());
    this.newReceiptId = deps.newReceiptId ?? ((seed: string) => `rcpt_${seed}_${randomUUID()}`);
  }

  publish(request: PublishDraftRequest): PublishDraftResponse {
    const validation = this.validate(request);
    if (validation !== null) {
      return validation;
    }

    const existingReceipt = this.receiptRepo.findByIdempotencyKey(
      request.tenantId,
      request.idempotencyKey,
    );
    if (existingReceipt !== undefined) {
      return {
        ok: true,
        code: 'OK',
        message: 'idempotent replay',
        receipt: { ...existingReceipt },
      };
    }

    const draft = this.draftRepo.findById(request.tenantId, request.draftId);
    if (draft === undefined) {
      return {
        ok: false,
        code: 'DRAFT_NOT_FOUND',
        message: `draft ${request.draftId} not found for tenant ${request.tenantId}`,
      };
    }

    if (draft.status === 'published') {
      return {
        ok: false,
        code: 'ALREADY_PUBLISHED',
        message: `draft ${request.draftId} already published at version ${draft.version}`,
      };
    }

    if (request.expectedVersion !== undefined && request.expectedVersion !== draft.version) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: `expected version ${request.expectedVersion} but current version is ${draft.version}`,
      };
    }

    const publishedAt = this.now().toISOString();
    const nextVersion = draft.version + 1;
    const updated: DraftRecord = {
      ...draft,
      status: 'published',
      version: nextVersion,
      updatedAt: publishedAt,
    };
    this.draftRepo.save(updated);

    const receipt: PublishReceipt = {
      receiptId: this.newReceiptId(`${request.tenantId}_${request.draftId}_${nextVersion}`),
      idempotencyKey: request.idempotencyKey,
      resultKind: 'published',
      draftId: request.draftId,
      version: nextVersion,
      publishedAt,
    };
    this.receiptRepo.save(request.tenantId, receipt);

    return {
      ok: true,
      code: 'OK',
      message: `draft ${request.draftId} published at version ${nextVersion}`,
      receipt: { ...receipt },
    };
  }

  private validate(request: PublishDraftRequest): PublishDraftResponse | null {
    if (request === null || typeof request !== 'object') {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'request body must be an object',
      };
    }
    if (!isNonEmptyString(request.tenantId)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'tenantId is required' };
    }
    if (!isNonEmptyString(request.draftId)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'draftId is required' };
    }
    if (!isNonEmptyString(request.idempotencyKey)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'idempotencyKey is required' };
    }
    if (!isOptionalFiniteNumber(request.expectedVersion)) {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'expectedVersion must be a finite number when provided',
      };
    }
    if (request.operatorId !== undefined && !isNonEmptyString(request.operatorId)) {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'operatorId must be a non-empty string when provided',
      };
    }
    return null;
  }
}

export interface PublishDraftHandlerDeps {
  service: PublishDraftService;
}

export function createPublishDraftHandler(deps: PublishDraftHandlerDeps) {
  return async function handler(request: PublishDraftRequest): Promise<PublishDraftResponse> {
    try {
      return deps.service.publish(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unexpected error';
      return {
        ok: false,
        code: 'INTERNAL_ERROR',
        message,
      };
    }
  };
}

export type PublishDraftHandler = ReturnType<typeof createPublishDraftHandler>;

export function createDefaultPublishDraftHandler(): PublishDraftHandler {
  const service = new PublishDraftService({
    draftRepo: new InMemoryDraftRepo(),
    receiptRepo: new InMemoryReceiptRepo(),
  });
  return createPublishDraftHandler({ service });
}
