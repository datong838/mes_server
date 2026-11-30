import { randomUUID } from 'node:crypto';

export type ResultKind = 'published' | 'already_published';

export interface PublishDraftRequest {
  employeeId: string;
  draftId: string;
  idempotencyKey?: string;
  operatorId?: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  employeeId: string;
  draftId: string;
  publishedVersion: number;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_NOT_PUBLISHABLE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: PublishDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface DraftRecord {
  draftId: string;
  employeeId: string;
  status: 'draft' | 'published';
  version: number;
  publishedVersion?: number;
  publishedAt?: string;
}

export interface PublishReceipt {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  employeeId: string;
  draftId: string;
  publishedVersion: number;
  publishedAt: string;
}

export interface EmployeeDraftRepo {
  findDraft(employeeId: string, draftId: string): Promise<DraftRecord | undefined>;
  markPublished(record: DraftRecord, publishedAt: string): Promise<DraftRecord>;
  findReceiptByIdempotencyKey(key: string): Promise<PublishReceipt | undefined>;
  saveReceipt(receipt: PublishReceipt): Promise<void>;
}

export class InMemoryEmployeeDraftRepo implements EmployeeDraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly receipts = new Map<string, PublishReceipt>();

  constructor(seed: DraftRecord[] = []) {
    for (const d of seed) {
      this.drafts.set(this.draftKey(d.employeeId, d.draftId), { ...d });
    }
  }

  private draftKey(employeeId: string, draftId: string): string {
    return `${employeeId}::${draftId}`;
  }

  async findDraft(employeeId: string, draftId: string): Promise<DraftRecord | undefined> {
    const found = this.drafts.get(this.draftKey(employeeId, draftId));
    return found ? { ...found } : undefined;
  }

  async markPublished(record: DraftRecord, publishedAt: string): Promise<DraftRecord> {
    const nextVersion = record.version + 1;
    const updated: DraftRecord = {
      ...record,
      status: 'published',
      version: nextVersion,
      publishedVersion: nextVersion,
      publishedAt,
    };
    this.drafts.set(this.draftKey(record.employeeId, record.draftId), updated);
    return { ...updated };
  }

  async findReceiptByIdempotencyKey(key: string): Promise<PublishReceipt | undefined> {
    const found = this.receipts.get(key);
    return found ? { ...found } : undefined;
  }

  async saveReceipt(receipt: PublishReceipt): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, { ...receipt });
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): { ok: true; value: PublishDraftRequest } | HandlerError {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.employeeId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'employeeId is required and must be a non-empty string' };
  }
  if (!isNonEmptyString(raw.draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required and must be a non-empty string' };
  }
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string when provided' };
  }
  if (raw.operatorId !== undefined && !isNonEmptyString(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId must be a non-empty string when provided' };
  }
  return {
    ok: true,
    value: {
      employeeId: raw.employeeId,
      draftId: raw.draftId,
      idempotencyKey: raw.idempotencyKey as string | undefined,
      operatorId: raw.operatorId as string | undefined,
    },
  };
}

export interface PublishDraftServiceDeps {
  repo: EmployeeDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export class PublishDraftService {
  private readonly repo: EmployeeDraftRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: PublishDraftServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async publish(req: PublishDraftRequest): Promise<HandlerResult> {
    const idempotencyKey = req.idempotencyKey ?? this.newId();

    const existingReceipt = await this.repo.findReceiptByIdempotencyKey(idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.employeeId !== req.employeeId || existingReceipt.draftId !== req.draftId) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different draft',
        };
      }
      return {
        ok: true,
        data: {
          receiptId: existingReceipt.receiptId,
          idempotencyKey: existingReceipt.idempotencyKey,
          resultKind: 'already_published',
          employeeId: existingReceipt.employeeId,
          draftId: existingReceipt.draftId,
          publishedVersion: existingReceipt.publishedVersion,
          publishedAt: existingReceipt.publishedAt,
        },
      };
    }

    const draft = await this.repo.findDraft(req.employeeId, req.draftId);
    if (!draft) {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: 'draft not found for employee' };
    }
    if (draft.status !== 'draft') {
      return { ok: false, code: 'DRAFT_NOT_PUBLISHABLE', message: 'draft is not in publishable state' };
    }

    const publishedAt = this.now().toISOString();
    const updated = await this.repo.markPublished(draft, publishedAt);
    const publishedVersion = updated.publishedVersion ?? updated.version;

    const receipt: PublishReceipt = {
      receiptId: this.newId(),
      idempotencyKey,
      resultKind: 'published',
      employeeId: req.employeeId,
      draftId: req.draftId,
      publishedVersion,
      publishedAt,
    };
    await this.repo.saveReceipt(receipt);

    return {
      ok: true,
      data: {
        receiptId: receipt.receiptId,
        idempotencyKey: receipt.idempotencyKey,
        resultKind: receipt.resultKind,
        employeeId: receipt.employeeId,
        draftId: receipt.draftId,
        publishedVersion: receipt.publishedVersion,
        publishedAt: receipt.publishedAt,
      },
    };
  }
}

export interface HandlerDeps {
  repo?: EmployeeDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export function createPublishDraftHandler(deps: HandlerDeps = {}) {
  const service = new PublishDraftService({
    repo: deps.repo ?? new InMemoryEmployeeDraftRepo(),
    now: deps.now,
    newId: deps.newId,
  });
  return async function handler(req: unknown): Promise<HandlerResult> {
    const validated = validateRequest(req);
    if ('ok' in validated && validated.ok === false) {
      return validated;
    }
    if (!('ok' in validated) || validated.ok !== true) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'invalid request' };
    }
    return service.publish(validated.value);
  };
}

export const handler = createPublishDraftHandler();
