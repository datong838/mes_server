import { randomUUID } from 'node:crypto';

export type DemandStatus = 'draft' | 'revising' | 'submitted' | 'approved' | 'rejected';

export interface DemandDraftRecord {
  demandId: string;
  tenantId: string;
  title: string;
  description: string;
  status: DemandStatus;
  revision: number;
  updatedAt: string;
  updatedBy: string;
}

export interface ReviseDraftRequest {
  tenantId: string;
  demandId: string;
  expectedRevision: number;
  title?: string;
  description?: string;
  operatorId: string;
  idempotencyKey: string;
}

export interface ReviseDraftResponse {
  demandId: string;
  revision: number;
  status: DemandStatus;
  updatedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'INVALID_STATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface DemandDraftRepo {
  findById(tenantId: string, demandId: string): Promise<DemandDraftRecord | undefined>;
  save(record: DemandDraftRecord): Promise<void>;
  findIdempotent(tenantId: string, idempotencyKey: string): Promise<ReviseDraftResponse | undefined>;
  saveIdempotent(tenantId: string, idempotencyKey: string, response: ReviseDraftResponse): Promise<void>;
}

export class InMemoryDemandDraftRepo implements DemandDraftRepo {
  private readonly drafts = new Map<string, DemandDraftRecord>();
  private readonly idempotency = new Map<string, ReviseDraftResponse>();

  private draftKey(tenantId: string, demandId: string): string {
    return `${tenantId}::${demandId}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  seed(record: DemandDraftRecord): void {
    this.drafts.set(this.draftKey(record.tenantId, record.demandId), { ...record });
  }

  async findById(tenantId: string, demandId: string): Promise<DemandDraftRecord | undefined> {
    const found = this.drafts.get(this.draftKey(tenantId, demandId));
    return found ? { ...found } : undefined;
  }

  async save(record: DemandDraftRecord): Promise<void> {
    this.drafts.set(this.draftKey(record.tenantId, record.demandId), { ...record });
  }

  async findIdempotent(tenantId: string, idempotencyKey: string): Promise<ReviseDraftResponse | undefined> {
    const found = this.idempotency.get(this.idemKey(tenantId, idempotencyKey));
    return found ? { ...found } : undefined;
  }

  async saveIdempotent(tenantId: string, idempotencyKey: string, response: ReviseDraftResponse): Promise<void> {
    this.idempotency.set(this.idemKey(tenantId, idempotencyKey), { ...response });
  }
}

const MAX_TITLE_LEN = 200;
const MAX_DESC_LEN = 20000;
const REVISABLE_STATUSES: readonly DemandStatus[] = ['draft', 'revising'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ReviseDraftRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required', details: { field: 'tenantId' } } };
  }
  if (!isNonEmptyString(raw.demandId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'demandId is required', details: { field: 'demandId' } } };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required', details: { field: 'operatorId' } } };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required', details: { field: 'idempotencyKey' } } };
  }
  if (typeof raw.expectedRevision !== 'number' || !Number.isInteger(raw.expectedRevision) || raw.expectedRevision < 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'expectedRevision must be a non-negative integer', details: { field: 'expectedRevision' } },
    };
  }

  let title: string | undefined;
  if (raw.title !== undefined) {
    if (typeof raw.title !== 'string' || raw.title.trim().length === 0) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'title must be a non-empty string', details: { field: 'title' } } };
    }
    if (raw.title.length > MAX_TITLE_LEN) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `title exceeds ${MAX_TITLE_LEN} chars`, details: { field: 'title' } } };
    }
    title = raw.title.trim();
  }

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string') {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'description must be a string', details: { field: 'description' } } };
    }
    if (raw.description.length > MAX_DESC_LEN) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `description exceeds ${MAX_DESC_LEN} chars`, details: { field: 'description' } } };
    }
    description = raw.description;
  }

  if (title === undefined && description === undefined) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'at least one of title or description must be provided' } };
  }

  return {
    ok: true,
    value: {
      tenantId: raw.tenantId,
      demandId: raw.demandId,
      expectedRevision: raw.expectedRevision,
      operatorId: raw.operatorId,
      idempotencyKey: raw.idempotencyKey,
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
    },
  };
}

export class DemandReviseDraftService {
  constructor(private readonly repo: DemandDraftRepo) {}

  async revise(input: unknown): Promise<HandlerResult<ReviseDraftResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    const replay = await this.repo.findIdempotent(req.tenantId, req.idempotencyKey);
    if (replay) {
      if (replay.demandId !== req.demandId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for a different demand',
            details: { demandId: replay.demandId },
          },
        };
      }
      return { ok: true, value: { ...replay, idempotentReplay: true } };
    }

    const draft = await this.repo.findById(req.tenantId, req.demandId);
    if (!draft) {
      return { ok: false, error: { code: 'NOT_FOUND', message: 'demand draft not found', details: { demandId: req.demandId } } };
    }

    if (!REVISABLE_STATUSES.includes(draft.status)) {
      return {
        ok: false,
        error: { code: 'INVALID_STATE', message: `demand in status ${draft.status} cannot be revised`, details: { status: draft.status } },
      };
    }

    if (draft.revision !== req.expectedRevision) {
      return {
        ok: false,
        error: {
          code: 'REVISION_CONFLICT',
          message: 'expectedRevision does not match current revision',
          details: { currentRevision: draft.revision, expectedRevision: req.expectedRevision },
        },
      };
    }

    const updatedAt = new Date().toISOString();
    const nextRevision = draft.revision + 1;
    const updated: DemandDraftRecord = {
      ...draft,
      title: req.title ?? draft.title,
      description: req.description ?? draft.description,
      status: 'revising',
      revision: nextRevision,
      updatedAt,
      updatedBy: req.operatorId,
    };
    await this.repo.save(updated);

    const response: ReviseDraftResponse = {
      demandId: updated.demandId,
      revision: nextRevision,
      status: updated.status,
      updatedAt,
      idempotentReplay: false,
    };
    await this.repo.saveIdempotent(req.tenantId, req.idempotencyKey, response);
    return { ok: true, value: response };
  }
}

export interface HandlerContext {
  requestId?: string;
}

export interface HandlerEnvelope<T> {
  requestId: string;
  result: HandlerResult<T>;
}

export function createReviseDraftHandler(repo: DemandDraftRepo): (input: unknown, ctx?: HandlerContext) => Promise<HandlerEnvelope<ReviseDraftResponse>> {
  const service = new DemandReviseDraftService(repo);
  return async (input: unknown, ctx?: HandlerContext): Promise<HandlerEnvelope<ReviseDraftResponse>> => {
    const requestId = ctx?.requestId ?? randomUUID();
    const result = await service.revise(input);
    return { requestId, result };
  };
}
