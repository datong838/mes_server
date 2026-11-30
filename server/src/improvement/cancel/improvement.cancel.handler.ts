import { randomUUID } from 'node:crypto';

export type ImprovementStatus = 'draft' | 'in_progress' | 'completed' | 'cancelled';

export interface ImprovementRecord {
  id: string;
  tenantId: string;
  title: string;
  status: ImprovementStatus;
  version: number;
  cancelledAt: string | null;
  cancelReason: string | null;
  updatedAt: string;
}

export interface CancelRequest {
  improvementId: string;
  tenantId: string;
  reason: string;
  idempotencyKey: string;
  expectedVersion?: number;
}

export interface CancelResponse {
  improvementId: string;
  status: ImprovementStatus;
  version: number;
  cancelledAt: string;
  cancelReason: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'ALREADY_CANCELLED'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface ImprovementRepo {
  findById(tenantId: string, improvementId: string): Promise<ImprovementRecord | null>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<CancelResponse | null>;
  saveCancellation(
    tenantId: string,
    improvementId: string,
    expectedVersion: number,
    reason: string,
    idempotencyKey: string,
    cancelledAt: string,
  ): Promise<{ record: ImprovementRecord; replay: boolean }>;
}

export interface InMemoryStore {
  records: Map<string, ImprovementRecord>;
  idempotency: Map<string, CancelResponse>;
}

function recordKey(tenantId: string, improvementId: string): string {
  return `${tenantId}::${improvementId}`;
}

function idempotencyKey(tenantId: string, key: string): string {
  return `${tenantId}::${key}`;
}

export function createInMemoryRepo(store?: InMemoryStore): ImprovementRepo & { store: InMemoryStore } {
  const state: InMemoryStore = store ?? {
    records: new Map<string, ImprovementRecord>(),
    idempotency: new Map<string, CancelResponse>(),
  };

  return {
    store: state,
    async findById(tenantId: string, improvementId: string): Promise<ImprovementRecord | null> {
      const found = state.records.get(recordKey(tenantId, improvementId));
      return found ?? null;
    },
    async findByIdempotencyKey(tenantId: string, key: string): Promise<CancelResponse | null> {
      const found = state.idempotency.get(idempotencyKey(tenantId, key));
      return found ?? null;
    },
    async saveCancellation(
      tenantId: string,
      improvementId: string,
      expectedVersion: number,
      reason: string,
      key: string,
      cancelledAt: string,
    ): Promise<{ record: ImprovementRecord; replay: boolean }> {
      const existing = state.idempotency.get(idempotencyKey(tenantId, key));
      if (existing) {
        const current = state.records.get(recordKey(tenantId, improvementId));
        if (current) {
          return { record: current, replay: true };
        }
      }
      const current = state.records.get(recordKey(tenantId, improvementId));
      if (!current) {
        throw new Error(`record not found: ${improvementId}`);
      }
      const next: ImprovementRecord = {
        ...current,
        status: 'cancelled',
        version: expectedVersion + 1,
        cancelledAt,
        cancelReason: reason,
        updatedAt: cancelledAt,
      };
      state.records.set(recordKey(tenantId, improvementId), next);
      const response: CancelResponse = {
        improvementId: next.id,
        status: next.status,
        version: next.version,
        cancelledAt,
        cancelReason: reason,
        idempotentReplay: false,
      };
      state.idempotency.set(idempotencyKey(tenantId, key), response);
      return { record: next, replay: false };
    },
  };
}

export function makeImprovementRecord(
  partial: Partial<ImprovementRecord> & { id: string; tenantId: string },
): ImprovementRecord {
  const now = new Date().toISOString();
  return {
    id: partial.id,
    tenantId: partial.tenantId,
    title: partial.title ?? 'untitled',
    status: partial.status ?? 'draft',
    version: partial.version ?? 1,
    cancelledAt: partial.cancelledAt ?? null,
    cancelReason: partial.cancelReason ?? null,
    updatedAt: partial.updatedAt ?? now,
  };
}

export function newIdempotencyKey(): string {
  return randomUUID();
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<CancelResponse> {
  return { ok: false, error: { code: 'INVALID_INPUT', message, details } };
}

function validate(input: unknown): HandlerResult<CancelResponse> | CancelRequest {
  if (input == null || typeof input !== 'object') {
    return invalid('input must be an object');
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.improvementId)) {
    return invalid('improvementId is required');
  }
  if (!isNonEmptyString(raw.tenantId)) {
    return invalid('tenantId is required');
  }
  if (!isNonEmptyString(raw.reason)) {
    return invalid('reason is required');
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return invalid('idempotencyKey is required');
  }
  let expectedVersion: number | undefined;
  if (raw.expectedVersion !== undefined && raw.expectedVersion !== null) {
    if (typeof raw.expectedVersion !== 'number' || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 1) {
      return invalid('expectedVersion must be a positive integer');
    }
    expectedVersion = raw.expectedVersion;
  }
  const request: CancelRequest = {
    improvementId: raw.improvementId,
    tenantId: raw.tenantId,
    reason: raw.reason,
    idempotencyKey: raw.idempotencyKey,
  };
  if (expectedVersion !== undefined) {
    request.expectedVersion = expectedVersion;
  }
  return request;
}

export class ImprovementCancelService {
  constructor(private readonly repo: ImprovementRepo) {}

  async cancel(request: CancelRequest): Promise<HandlerResult<CancelResponse>> {
    const replay = await this.repo.findByIdempotencyKey(request.tenantId, request.idempotencyKey);
    if (replay) {
      return { ok: true, data: { ...replay, idempotentReplay: true } };
    }

    const record = await this.repo.findById(request.tenantId, request.improvementId);
    if (!record) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `improvement not found: ${request.improvementId}`,
          details: { improvementId: request.improvementId, tenantId: request.tenantId },
        },
      };
    }

    if (record.status === 'cancelled') {
      return {
        ok: false,
        error: {
          code: 'ALREADY_CANCELLED',
          message: `improvement already cancelled: ${request.improvementId}`,
          details: { improvementId: request.improvementId, version: record.version },
        },
      };
    }

    if (request.expectedVersion !== undefined && request.expectedVersion !== record.version) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'expectedVersion does not match current version',
          details: { expectedVersion: request.expectedVersion, currentVersion: record.version },
        },
      };
    }

    const cancelledAt = new Date().toISOString();
    const saved = await this.repo.saveCancellation(
      request.tenantId,
      request.improvementId,
      record.version,
      request.reason,
      request.idempotencyKey,
      cancelledAt,
    );

    const data: CancelResponse = {
      improvementId: saved.record.id,
      status: saved.record.status,
      version: saved.record.version,
      cancelledAt: saved.record.cancelledAt ?? cancelledAt,
      cancelReason: saved.record.cancelReason ?? request.reason,
      idempotentReplay: saved.replay,
    };
    return { ok: true, data };
  }
}

export async function improvementCancelHandler(
  input: unknown,
  repo: ImprovementRepo,
): Promise<HandlerResult<CancelResponse>> {
  const validated = validate(input);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as HandlerResult<CancelResponse>;
  }
  const request = validated as CancelRequest;
  try {
    const service = new ImprovementCancelService(repo);
    return await service.cancel(request);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}
