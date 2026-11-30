import { randomUUID } from 'node:crypto';

/**
 * energy.reading.confirm
 * 模块 M-energy / 域 energy
 *
 * 确认一条能耗读数（reading）。确认后读数状态由 pending -> confirmed，
 * 并记录确认人与确认时间。幂等：同一 readingId 重复确认返回首次确认结果。
 */

export type ReadingStatus = 'pending' | 'confirmed' | 'rejected';

export interface EnergyReadingRecord {
  readingId: string;
  meterId: string;
  periodStart: string;
  periodEnd: string;
  value: number;
  unit: string;
  status: ReadingStatus;
  confirmedBy: string | null;
  confirmedAt: string | null;
  version: number;
}

export interface ConfirmReadingRequest {
  readingId: string;
  operatorId: string;
  remark?: string;
}

export interface ConfirmReadingResponse {
  readingId: string;
  status: ReadingStatus;
  confirmedBy: string;
  confirmedAt: string;
  version: number;
  idempotent: boolean;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'READING_NOT_FOUND'
  | 'READING_ALREADY_REJECTED'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface ReadingRepo {
  findById(readingId: string): Promise<EnergyReadingRecord | null>;
  confirm(
    readingId: string,
    operatorId: string,
    confirmedAt: string,
    expectedVersion: number,
  ): Promise<EnergyReadingRecord | null>;
}

export interface HandlerDeps {
  repo: ReadingRepo;
  now?: () => Date;
  newId?: () => string;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  if (v == null || typeof v !== 'object') return false;
  const candidate = v as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ConfirmReadingRequest> {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.readingId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'readingId is required', details: { field: 'readingId' } },
    };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required', details: { field: 'operatorId' } },
    };
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string', details: { field: 'remark' } },
    };
  }
  const req: ConfirmReadingRequest = {
    readingId: raw.readingId.trim(),
    operatorId: raw.operatorId.trim(),
  };
  if (typeof raw.remark === 'string') {
    req.remark = raw.remark;
  }
  return { ok: true, data: req };
}

export async function confirmReading(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<ConfirmReadingResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) return validated;
  const req = validated.data;

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  try {
    const existing = await deps.repo.findById(req.readingId);
    if (existing == null) {
      return {
        ok: false,
        error: {
          code: 'READING_NOT_FOUND',
          message: `reading ${req.readingId} not found`,
          details: { readingId: req.readingId },
        },
      };
    }

    if (existing.status === 'rejected') {
      return {
        ok: false,
        error: {
          code: 'READING_ALREADY_REJECTED',
          message: `reading ${req.readingId} has been rejected`,
          details: { readingId: req.readingId },
        },
      };
    }

    if (existing.status === 'confirmed') {
      return {
        ok: true,
        data: {
          readingId: existing.readingId,
          status: existing.status,
          confirmedBy: existing.confirmedBy ?? req.operatorId,
          confirmedAt: existing.confirmedAt ?? now().toISOString(),
          version: existing.version,
          idempotent: true,
        },
      };
    }

    const confirmedAt = now().toISOString();
    const updated = await deps.repo.confirm(
      req.readingId,
      req.operatorId,
      confirmedAt,
      existing.version,
    );

    if (updated == null) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: `reading ${req.readingId} was modified concurrently`,
          details: { readingId: req.readingId, expectedVersion: existing.version },
        },
      };
    }

    return {
      ok: true,
      data: {
        readingId: updated.readingId,
        status: updated.status,
        confirmedBy: updated.confirmedBy ?? req.operatorId,
        confirmedAt: updated.confirmedAt ?? confirmedAt,
        version: updated.version,
        idempotent: false,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL', message, details: { traceId: newId() } },
    };
  }
}

export function createInMemoryReadingRepo(seed: EnergyReadingRecord[] = []): ReadingRepo {
  const store = new Map<string, EnergyReadingRecord>();
  for (const r of seed) store.set(r.readingId, { ...r });

  return {
    async findById(readingId: string): Promise<EnergyReadingRecord | null> {
      const found = store.get(readingId);
      return found ? { ...found } : null;
    },
    async confirm(
      readingId: string,
      operatorId: string,
      confirmedAt: string,
      expectedVersion: number,
    ): Promise<EnergyReadingRecord | null> {
      const current = store.get(readingId);
      if (current == null) return null;
      if (current.version !== expectedVersion) return null;
      const next: EnergyReadingRecord = {
        ...current,
        status: 'confirmed',
        confirmedBy: operatorId,
        confirmedAt,
        version: current.version + 1,
      };
      store.set(readingId, next);
      return { ...next };
    },
  };
}
