import { randomUUID } from 'node:crypto';

export type EnergyChannelStatus = 'active' | 'retired';

export interface EnergyChannelRecord {
  channelId: string;
  tenantId: string;
  name: string;
  status: EnergyChannelStatus;
  retiredAt: string | null;
  retireReason: string | null;
  updatedAt: string;
}

export interface RetireChannelRequest {
  channelId: string;
  tenantId: string;
  reason?: string;
  operatorId?: string;
}

export interface RetireChannelResponse {
  channelId: string;
  tenantId: string;
  status: EnergyChannelStatus;
  retiredAt: string;
  retireReason: string | null;
  idempotent: boolean;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CHANNEL_NOT_FOUND'
  | 'CHANNEL_ALREADY_RETIRED'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  if (v == null || typeof v !== 'object') return false;
  const candidate = v as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

export interface ChannelRepo {
  findById(tenantId: string, channelId: string): Promise<EnergyChannelRecord | null>;
  markRetired(
    tenantId: string,
    channelId: string,
    retiredAt: string,
    retireReason: string | null,
  ): Promise<EnergyChannelRecord>;
}

export interface RetireChannelDeps {
  repo: ChannelRepo;
  now?: () => Date;
  newId?: () => string;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<RetireChannelRequest> {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.channelId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'channelId is required' },
    };
  }
  if (!isNonEmptyString(raw.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' },
    };
  }
  if (raw.reason != null && typeof raw.reason !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'reason must be a string when provided' },
    };
  }
  if (raw.operatorId != null && typeof raw.operatorId !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId must be a string when provided' },
    };
  }
  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
  const operatorId = typeof raw.operatorId === 'string' ? raw.operatorId.trim() : '';
  return {
    ok: true,
    data: {
      channelId: raw.channelId.trim(),
      tenantId: raw.tenantId.trim(),
      reason: reason.length > 0 ? reason : undefined,
      operatorId: operatorId.length > 0 ? operatorId : undefined,
    },
  };
}

export async function retireChannel(
  input: unknown,
  deps: RetireChannelDeps,
): Promise<HandlerResult<RetireChannelResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) return validated;
  const req = validated.data;

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  try {
    const existing = await deps.repo.findById(req.tenantId, req.channelId);
    if (existing == null) {
      return {
        ok: false,
        error: {
          code: 'CHANNEL_NOT_FOUND',
          message: `channel ${req.channelId} not found for tenant ${req.tenantId}`,
          details: { channelId: req.channelId, tenantId: req.tenantId },
        },
      };
    }

    if (existing.status === 'retired') {
      const retiredAt = existing.retiredAt ?? now().toISOString();
      return {
        ok: true,
        data: {
          channelId: existing.channelId,
          tenantId: existing.tenantId,
          status: 'retired',
          retiredAt,
          retireReason: existing.retireReason,
          idempotent: true,
        },
      };
    }

    const retiredAt = now().toISOString();
    const retireReason = req.reason ?? null;
    const updated = await deps.repo.markRetired(
      req.tenantId,
      req.channelId,
      retiredAt,
      retireReason,
    );

    // newId is reserved for audit trail correlation in downstream wiring.
    void newId;

    return {
      ok: true,
      data: {
        channelId: updated.channelId,
        tenantId: updated.tenantId,
        status: 'retired',
        retiredAt: updated.retiredAt ?? retiredAt,
        retireReason: updated.retireReason,
        idempotent: false,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message },
    };
  }
}

export function createInMemoryChannelRepo(
  seed: EnergyChannelRecord[] = [],
): ChannelRepo {
  const store = new Map<string, EnergyChannelRecord>();
  for (const rec of seed) {
    store.set(`${rec.tenantId}::${rec.channelId}`, { ...rec });
  }
  return {
    async findById(tenantId: string, channelId: string): Promise<EnergyChannelRecord | null> {
      const found = store.get(`${tenantId}::${channelId}`);
      return found ? { ...found } : null;
    },
    async markRetired(
      tenantId: string,
      channelId: string,
      retiredAt: string,
      retireReason: string | null,
    ): Promise<EnergyChannelRecord> {
      const key = `${tenantId}::${channelId}`;
      const found = store.get(key);
      if (!found) {
        throw new Error(`channel ${channelId} not found for tenant ${tenantId}`);
      }
      const updated: EnergyChannelRecord = {
        ...found,
        status: 'retired',
        retiredAt,
        retireReason,
        updatedAt: retiredAt,
      };
      store.set(key, updated);
      return { ...updated };
    },
  };
}
