import { randomUUID } from 'node:crypto';

export type DraftStatus = 'draft' | 'pending_approval' | 'approved' | 'rejected';

export interface DraftRecord {
  id: string;
  tenantId: string;
  title: string;
  status: DraftStatus;
  version: number;
  submittedAt: string | null;
  submittedBy: string | null;
  updatedAt: string;
}

export interface SubmitForApprovalRequest {
  draftId: string;
  tenantId: string;
  operatorId: string;
  expectedVersion?: number;
  comment?: string;
}

export interface SubmitForApprovalResponse {
  draftId: string;
  status: DraftStatus;
  version: number;
  submittedAt: string;
  submittedBy: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INVALID_STATE_TRANSITION'
  | 'ALREADY_SUBMITTED'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface DraftRepo {
  findById(tenantId: string, draftId: string): Promise<DraftRecord | null>;
  updateStatus(
    tenantId: string,
    draftId: string,
    expectedVersion: number,
    patch: Pick<DraftRecord, 'status' | 'version' | 'submittedAt' | 'submittedBy' | 'updatedAt'>,
  ): Promise<DraftRecord | null>;
}

export interface IdempotencyStore {
  get(key: string): Promise<SubmitForApprovalResponse | null>;
  set(key: string, value: SubmitForApprovalResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: DraftRepo;
  idempotency: IdempotencyStore;
  clock?: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_COMMENT_LENGTH = 2000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<SubmitForApprovalRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.draftId) || !ID_PATTERN.test(raw.draftId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'draftId is required and must match ^[A-Za-z0-9_-]{1,64}$' },
    };
  }
  if (!isNonEmptyString(raw.tenantId) || !ID_PATTERN.test(raw.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required and must match ^[A-Za-z0-9_-]{1,64}$' },
    };
  }
  if (!isNonEmptyString(raw.operatorId) || !ID_PATTERN.test(raw.operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required and must match ^[A-Za-z0-9_-]{1,64}$' },
    };
  }

  let expectedVersion: number | undefined;
  if (raw.expectedVersion !== undefined && raw.expectedVersion !== null) {
    if (typeof raw.expectedVersion !== 'number' || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 1) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer when provided' },
      };
    }
    expectedVersion = raw.expectedVersion;
  }

  let comment: string | undefined;
  if (raw.comment !== undefined && raw.comment !== null) {
    if (typeof raw.comment !== 'string') {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'comment must be a string' } };
    }
    if (raw.comment.length > MAX_COMMENT_LENGTH) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `comment must be at most ${MAX_COMMENT_LENGTH} characters` },
      };
    }
    comment = raw.comment;
  }

  const req: SubmitForApprovalRequest = {
    draftId: raw.draftId,
    tenantId: raw.tenantId,
    operatorId: raw.operatorId,
  };
  if (expectedVersion !== undefined) req.expectedVersion = expectedVersion;
  if (comment !== undefined) req.comment = comment;
  return { ok: true, data: req };
}

function idempotencyKey(req: SubmitForApprovalRequest): string {
  return `draft.submitForApproval:${req.tenantId}:${req.draftId}:${req.operatorId}`;
}

export function createSubmitForApprovalHandler(deps: HandlerDeps) {
  const clock: Clock = deps.clock ?? { now: () => new Date() };

  return async function submitForApproval(input: unknown): Promise<HandlerResult<SubmitForApprovalResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) return validated;
    const req = validated.data;

    try {
      const key = idempotencyKey(req);
      const cached = await deps.idempotency.get(key);
      if (cached) {
        return { ok: true, data: cached };
      }

      const draft = await deps.repo.findById(req.tenantId, req.draftId);
      if (!draft) {
        return {
          ok: false,
          error: { code: 'DRAFT_NOT_FOUND', message: `draft ${req.draftId} not found for tenant ${req.tenantId}` },
        };
      }

      if (draft.status === 'pending_approval') {
        const existing: SubmitForApprovalResponse = {
          draftId: draft.id,
          status: draft.status,
          version: draft.version,
          submittedAt: draft.submittedAt ?? clock.now().toISOString(),
          submittedBy: draft.submittedBy ?? req.operatorId,
        };
        await deps.idempotency.set(key, existing);
        return { ok: true, data: existing };
      }

      if (draft.status !== 'draft') {
        return {
          ok: false,
          error: {
            code: 'INVALID_STATE_TRANSITION',
            message: `cannot submit draft in status ${draft.status}`,
            details: { currentStatus: draft.status },
          },
        };
      }

      if (req.expectedVersion !== undefined && req.expectedVersion !== draft.version) {
        return {
          ok: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: 'draft version mismatch',
            details: { expectedVersion: req.expectedVersion, actualVersion: draft.version },
          },
        };
      }

      const nowIso = clock.now().toISOString();
      const nextVersion = draft.version + 1;
      const updated = await deps.repo.updateStatus(req.tenantId, req.draftId, draft.version, {
        status: 'pending_approval',
        version: nextVersion,
        submittedAt: nowIso,
        submittedBy: req.operatorId,
        updatedAt: nowIso,
      });

      if (!updated) {
        return {
          ok: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: 'draft was modified concurrently',
            details: { expectedVersion: draft.version },
          },
        };
      }

      const response: SubmitForApprovalResponse = {
        draftId: updated.id,
        status: updated.status,
        version: updated.version,
        submittedAt: updated.submittedAt ?? nowIso,
        submittedBy: updated.submittedBy ?? req.operatorId,
      };
      await deps.idempotency.set(key, response);
      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly store = new Map<string, DraftRecord>();

  private key(tenantId: string, draftId: string): string {
    return `${tenantId}:${draftId}`;
  }

  seed(record: DraftRecord): void {
    this.store.set(this.key(record.tenantId, record.id), { ...record });
  }

  async findById(tenantId: string, draftId: string): Promise<DraftRecord | null> {
    const found = this.store.get(this.key(tenantId, draftId));
    return found ? { ...found } : null;
  }

  async updateStatus(
    tenantId: string,
    draftId: string,
    expectedVersion: number,
    patch: Pick<DraftRecord, 'status' | 'version' | 'submittedAt' | 'submittedBy' | 'updatedAt'>,
  ): Promise<DraftRecord | null> {
    const k = this.key(tenantId, draftId);
    const current = this.store.get(k);
    if (!current || current.version !== expectedVersion) return null;
    const next: DraftRecord = { ...current, ...patch };
    this.store.set(k, next);
    return { ...next };
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly store = new Map<string, SubmitForApprovalResponse>();

  async get(key: string): Promise<SubmitForApprovalResponse | null> {
    const found = this.store.get(key);
    return found ? { ...found } : null;
  }

  async set(key: string, value: SubmitForApprovalResponse): Promise<void> {
    this.store.set(key, { ...value });
  }
}

export function newDraftId(): string {
  return randomUUID();
}
