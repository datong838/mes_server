import { randomUUID } from 'node:crypto';

export type DraftStatus = 'editable' | 'cancelled' | 'submitted';

export interface DraftRecord {
  draftId: string;
  tenantId: string;
  ownerId: string;
  status: DraftStatus;
  version: number;
  updatedAt: string;
}

export interface CancelEditableRequest {
  draftId: string;
  tenantId: string;
  ownerId: string;
  expectedVersion?: number;
  idempotencyKey?: string;
}

export interface CancelEditableResponse {
  draftId: string;
  status: DraftStatus;
  version: number;
  cancelledAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'FORBIDDEN'
  | 'VERSION_CONFLICT'
  | 'DRAFT_NOT_EDITABLE';

export class DraftError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;

  constructor(code: ErrorCode, message: string, httpStatus: number) {
    super(message);
    this.name = 'DraftError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface DraftRepo {
  findById(tenantId: string, draftId: string): Promise<DraftRecord | null>;
  save(record: DraftRecord): Promise<void>;
  findIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CancelEditableResponse | null>;
  saveIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
    result: CancelEditableResponse,
  ): Promise<void>;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly idempotent = new Map<string, CancelEditableResponse>();

  private draftKey(tenantId: string, draftId: string): string {
    return `${tenantId}::${draftId}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  seed(record: DraftRecord): void {
    this.drafts.set(this.draftKey(record.tenantId, record.draftId), { ...record });
  }

  async findById(tenantId: string, draftId: string): Promise<DraftRecord | null> {
    const found = this.drafts.get(this.draftKey(tenantId, draftId));
    return found ? { ...found } : null;
  }

  async save(record: DraftRecord): Promise<void> {
    this.drafts.set(this.draftKey(record.tenantId, record.draftId), { ...record });
  }

  async findIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CancelEditableResponse | null> {
    const found = this.idempotent.get(this.idemKey(tenantId, idempotencyKey));
    return found ? { ...found } : null;
  }

  async saveIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
    result: CancelEditableResponse,
  ): Promise<void> {
    this.idempotent.set(this.idemKey(tenantId, idempotencyKey), { ...result });
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateRequest(input: unknown): CancelEditableRequest {
  if (typeof input !== 'object' || input === null) {
    throw new DraftError('INVALID_ARGUMENT', 'request body must be an object', 400);
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw['draftId'])) {
    throw new DraftError('INVALID_ARGUMENT', 'draftId is required', 400);
  }
  if (!isNonEmptyString(raw['tenantId'])) {
    throw new DraftError('INVALID_ARGUMENT', 'tenantId is required', 400);
  }
  if (!isNonEmptyString(raw['ownerId'])) {
    throw new DraftError('INVALID_ARGUMENT', 'ownerId is required', 400);
  }
  const expectedVersion = raw['expectedVersion'];
  if (
    expectedVersion !== undefined &&
    (typeof expectedVersion !== 'number' ||
      !Number.isInteger(expectedVersion) ||
      expectedVersion < 0)
  ) {
    throw new DraftError('INVALID_ARGUMENT', 'expectedVersion must be a non-negative integer', 400);
  }
  const idempotencyKey = raw['idempotencyKey'];
  if (idempotencyKey !== undefined && !isNonEmptyString(idempotencyKey)) {
    throw new DraftError('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string', 400);
  }
  return {
    draftId: raw['draftId'],
    tenantId: raw['tenantId'],
    ownerId: raw['ownerId'],
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  };
}

export class CancelEditableService {
  constructor(private readonly repo: DraftRepo) {}

  async execute(req: CancelEditableRequest): Promise<CancelEditableResponse> {
    if (req.idempotencyKey) {
      const replay = await this.repo.findIdempotentResult(req.tenantId, req.idempotencyKey);
      if (replay) {
        return { ...replay, idempotentReplay: true };
      }
    }

    const draft = await this.repo.findById(req.tenantId, req.draftId);
    if (!draft) {
      throw new DraftError('DRAFT_NOT_FOUND', `draft ${req.draftId} not found`, 404);
    }
    if (draft.ownerId !== req.ownerId) {
      throw new DraftError('FORBIDDEN', 'owner mismatch', 403);
    }
    if (req.expectedVersion !== undefined && draft.version !== req.expectedVersion) {
      throw new DraftError(
        'VERSION_CONFLICT',
        `expected version ${req.expectedVersion} but got ${draft.version}`,
        409,
      );
    }
    if (draft.status !== 'editable') {
      throw new DraftError(
        'DRAFT_NOT_EDITABLE',
        `draft status ${draft.status} cannot be cancelled`,
        409,
      );
    }

    const cancelledAt = new Date().toISOString();
    const updated: DraftRecord = {
      ...draft,
      status: 'cancelled',
      version: draft.version + 1,
      updatedAt: cancelledAt,
    };
    await this.repo.save(updated);

    const result: CancelEditableResponse = {
      draftId: updated.draftId,
      status: updated.status,
      version: updated.version,
      cancelledAt,
      idempotentReplay: false,
    };
    if (req.idempotencyKey) {
      await this.repo.saveIdempotentResult(req.tenantId, req.idempotencyKey, result);
    }
    return result;
  }
}

export interface HandlerResult {
  status: number;
  body: CancelEditableResponse | { code: ErrorCode; message: string; traceId: string };
}

export class CancelEditableHandler {
  private readonly service: CancelEditableService;

  constructor(repo: DraftRepo) {
    this.service = new CancelEditableService(repo);
  }

  async handle(input: unknown): Promise<HandlerResult> {
    const traceId = randomUUID();
    try {
      const req = validateRequest(input);
      const body = await this.service.execute(req);
      return { status: 200, body };
    } catch (err) {
      if (err instanceof DraftError) {
        return {
          status: err.httpStatus,
          body: { code: err.code, message: err.message, traceId },
        };
      }
      return {
        status: 500,
        body: {
          code: 'INVALID_ARGUMENT',
          message: err instanceof Error ? err.message : 'internal error',
          traceId,
        },
      };
    }
  }
}
