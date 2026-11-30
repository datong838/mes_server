import { randomUUID } from 'node:crypto';

export type CostStatus = 'draft' | 'pending' | 'approved' | 'published' | 'rejected';

export interface CostRecord {
  id: string;
  tenantId: string;
  period: string;
  status: CostStatus;
  approvedBy: string | null;
  approvedAt: string | null;
  publishedAt: string | null;
  version: number;
}

export interface PublishApprovedRequest {
  tenantId: string;
  costId: string;
  operatorId: string;
  comment?: string;
}

export interface PublishApprovedResponse {
  costId: string;
  status: CostStatus;
  publishedAt: string;
  version: number;
}

export type CostErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INVALID_STATE'
  | 'IDEMPOTENT_REPLAY';

export interface CostError {
  code: CostErrorCode;
  message: string;
}

export function isCostError<T>(v: T | CostError): v is CostError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

export interface CostRepo {
  findById(tenantId: string, costId: string): Promise<CostRecord | null>;
  update(record: CostRecord): Promise<CostRecord>;
}

export interface HandlerDeps {
  repo: CostRepo;
  newId?: () => string;
  now?: () => Date;
}

export type HandlerResult =
  | { ok: true; data: PublishApprovedResponse }
  | { ok: false; error: CostError };

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(input: unknown): PublishApprovedRequest | CostError {
  if (input == null || typeof input !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId)) {
    return { code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(raw.costId)) {
    return { code: 'INVALID_ARGUMENT', message: 'costId is required' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (raw.comment !== undefined && typeof raw.comment !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'comment must be a string' };
  }
  const req: PublishApprovedRequest = {
    tenantId: raw.tenantId,
    costId: raw.costId,
    operatorId: raw.operatorId,
  };
  if (typeof raw.comment === 'string') {
    req.comment = raw.comment;
  }
  return req;
}

export function createPublishApprovedHandler(deps: HandlerDeps) {
  const newId: () => string = deps.newId ?? randomUUID;
  const now: () => Date = deps.now ?? (() => new Date());

  return async function publishApproved(input: unknown): Promise<HandlerResult> {
    const parsed = validate(input);
    if (isCostError(parsed)) {
      return { ok: false, error: parsed };
    }

    const record = await deps.repo.findById(parsed.tenantId, parsed.costId);
    if (record === null) {
      return { ok: false, error: { code: 'NOT_FOUND', message: 'cost record not found' } };
    }

    if (record.status === 'published') {
      return {
        ok: false,
        error: { code: 'IDEMPOTENT_REPLAY', message: 'cost already published' },
      };
    }

    if (record.status !== 'approved') {
      return {
        ok: false,
        error: {
          code: 'INVALID_STATE',
          message: `cannot publish cost in status ${record.status}`,
        },
      };
    }

    const publishedAt = now().toISOString();
    const updated: CostRecord = {
      ...record,
      id: record.id.length > 0 ? record.id : newId(),
      status: 'published',
      publishedAt,
      version: record.version + 1,
    };
    const saved = await deps.repo.update(updated);

    return {
      ok: true,
      data: {
        costId: saved.id,
        status: saved.status,
        publishedAt: saved.publishedAt ?? publishedAt,
        version: saved.version,
      },
    };
  };
}

export class InMemoryCostRepo implements CostRepo {
  private readonly store = new Map<string, CostRecord>();

  constructor(seed: CostRecord[] = []) {
    for (const r of seed) {
      this.store.set(`${r.tenantId}:${r.id}`, { ...r });
    }
  }

  async findById(tenantId: string, costId: string): Promise<CostRecord | null> {
    const found = this.store.get(`${tenantId}:${costId}`);
    return found ? { ...found } : null;
  }

  async update(record: CostRecord): Promise<CostRecord> {
    this.store.set(`${record.tenantId}:${record.id}`, { ...record });
    return { ...record };
  }
}
