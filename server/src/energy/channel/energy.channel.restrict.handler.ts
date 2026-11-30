import { randomUUID } from 'node:crypto';

export type ChannelStatus = 'active' | 'restricted' | 'suspended';

export interface RestrictChannelRequest {
  channelId: string;
  reason: string;
  operatorId: string;
  effectiveFrom?: string;
  effectiveTo?: string;
}

export interface RestrictChannelResponse {
  channelId: string;
  status: ChannelStatus;
  restrictionId: string;
  reason: string;
  operatorId: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  updatedAt: string;
}

export interface ChannelRecord {
  channelId: string;
  status: ChannelStatus;
  restrictionId: string | null;
  reason: string | null;
  operatorId: string | null;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  updatedAt: string;
}

export interface ChannelRepo {
  findById(channelId: string): Promise<ChannelRecord | null>;
  saveRestriction(record: ChannelRecord): Promise<void>;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CHANNEL_NOT_FOUND'
  | 'ALREADY_RESTRICTED'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

export interface RestrictDeps {
  repo: ChannelRepo;
  newId?: () => string;
  now?: () => Date;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function parseIsoDate(v: unknown): Date | null {
  if (typeof v !== 'string' || v.trim().length === 0) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function validateRequest(
  input: unknown,
): HandlerResult<RestrictChannelRequest> {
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
  if (!isNonEmptyString(raw.reason)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'reason is required' },
    };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required' },
    };
  }
  let effectiveFrom: string | undefined;
  if (raw.effectiveFrom !== undefined && raw.effectiveFrom !== null) {
    const d = parseIsoDate(raw.effectiveFrom);
    if (d === null) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'effectiveFrom must be an ISO date' },
      };
    }
    effectiveFrom = d.toISOString();
  }
  let effectiveTo: string | undefined;
  if (raw.effectiveTo !== undefined && raw.effectiveTo !== null) {
    const d = parseIsoDate(raw.effectiveTo);
    if (d === null) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'effectiveTo must be an ISO date' },
      };
    }
    effectiveTo = d.toISOString();
  }
  if (effectiveFrom !== undefined && effectiveTo !== undefined) {
    if (new Date(effectiveTo).getTime() <= new Date(effectiveFrom).getTime()) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'effectiveTo must be after effectiveFrom',
        },
      };
    }
  }
  return {
    ok: true,
    value: {
      channelId: raw.channelId.trim(),
      reason: raw.reason.trim(),
      operatorId: raw.operatorId.trim(),
      effectiveFrom,
      effectiveTo,
    },
  };
}

export async function restrictChannel(
  input: unknown,
  deps: RestrictDeps,
): Promise<HandlerResult<RestrictChannelResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) return validated;
  const req = validated.value;

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  try {
    const existing = await deps.repo.findById(req.channelId);
    if (existing === null) {
      return {
        ok: false,
        error: {
          code: 'CHANNEL_NOT_FOUND',
          message: `channel ${req.channelId} not found`,
        },
      };
    }
    if (existing.status === 'restricted') {
      return {
        ok: false,
        error: {
          code: 'ALREADY_RESTRICTED',
          message: `channel ${req.channelId} already restricted`,
        },
      };
    }

    const nowIso = now().toISOString();
    const restrictionId = newId();
    const effectiveFrom = req.effectiveFrom ?? nowIso;
    const effectiveTo = req.effectiveTo ?? null;

    const updated: ChannelRecord = {
      channelId: existing.channelId,
      status: 'restricted',
      restrictionId,
      reason: req.reason,
      operatorId: req.operatorId,
      effectiveFrom,
      effectiveTo,
      updatedAt: nowIso,
    };
    await deps.repo.saveRestriction(updated);

    return {
      ok: true,
      value: {
        channelId: updated.channelId,
        status: updated.status,
        restrictionId,
        reason: req.reason,
        operatorId: req.operatorId,
        effectiveFrom,
        effectiveTo,
        updatedAt: nowIso,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export class InMemoryChannelRepo implements ChannelRepo {
  private readonly store = new Map<string, ChannelRecord>();

  constructor(seed: ChannelRecord[] = []) {
    for (const r of seed) this.store.set(r.channelId, { ...r });
  }

  async findById(channelId: string): Promise<ChannelRecord | null> {
    const found = this.store.get(channelId);
    return found ? { ...found } : null;
  }

  async saveRestriction(record: ChannelRecord): Promise<void> {
    this.store.set(record.channelId, { ...record });
  }
}
