import { randomUUID } from 'node:crypto';

export type AttributionChannel = 'native' | 'web' | 'offline';

export interface PrepareNativeAttributionPlanRequest {
  tenantId: string;
  materialId: string;
  campaignId: string;
  channels: AttributionChannel[];
  requestedBy: string;
  idempotencyKey: string;
  windowStartIso: string;
  windowEndIso: string;
}

export interface AttributionPlanItem {
  channel: AttributionChannel;
  weight: number;
}

export interface PrepareNativeAttributionPlanResponse {
  planId: string;
  tenantId: string;
  materialId: string;
  campaignId: string;
  items: AttributionPlanItem[];
  windowStartIso: string;
  windowEndIso: string;
  createdAtIso: string;
  idempotentReplay: boolean;
}

export type MaterialErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_WINDOW'
  | 'INVALID_CHANNEL'
  | 'DUPLICATE_IDEMPOTENCY_KEY_CONFLICT';

export class MaterialError extends Error {
  public readonly code: MaterialErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: MaterialErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'MaterialError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

const VALID_CHANNELS: readonly AttributionChannel[] = ['native', 'web', 'offline'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseIsoDate(value: string, field: string): number {
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) {
    throw new MaterialError('INVALID_ARGUMENT', `${field} must be a valid ISO date string`, { field, value });
  }
  return ts;
}

export function validateRequest(input: unknown): PrepareNativeAttributionPlanRequest {
  if (typeof input !== 'object' || input === null) {
    throw new MaterialError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  const requiredStringFields: Array<keyof PrepareNativeAttributionPlanRequest> = [
    'tenantId',
    'materialId',
    'campaignId',
    'requestedBy',
    'idempotencyKey',
    'windowStartIso',
    'windowEndIso',
  ];
  for (const field of requiredStringFields) {
    if (!isNonEmptyString(raw[field])) {
      throw new MaterialError('MISSING_FIELD', `field ${field} is required and must be a non-empty string`, {
        field,
      });
    }
  }

  const channelsRaw = raw['channels'];
  if (!Array.isArray(channelsRaw) || channelsRaw.length === 0) {
    throw new MaterialError('MISSING_FIELD', 'field channels is required and must be a non-empty array', {
      field: 'channels',
    });
  }
  const channels: AttributionChannel[] = [];
  for (const ch of channelsRaw) {
    if (typeof ch !== 'string' || !VALID_CHANNELS.includes(ch as AttributionChannel)) {
      throw new MaterialError('INVALID_CHANNEL', `unsupported attribution channel: ${String(ch)}`, {
        channel: ch,
        allowed: VALID_CHANNELS,
      });
    }
    if (!channels.includes(ch as AttributionChannel)) {
      channels.push(ch as AttributionChannel);
    }
  }

  const windowStartIso = raw['windowStartIso'] as string;
  const windowEndIso = raw['windowEndIso'] as string;
  const startTs = parseIsoDate(windowStartIso, 'windowStartIso');
  const endTs = parseIsoDate(windowEndIso, 'windowEndIso');
  if (startTs >= endTs) {
    throw new MaterialError('INVALID_WINDOW', 'windowStartIso must be strictly before windowEndIso', {
      windowStartIso,
      windowEndIso,
    });
  }

  return {
    tenantId: raw['tenantId'] as string,
    materialId: raw['materialId'] as string,
    campaignId: raw['campaignId'] as string,
    channels,
    requestedBy: raw['requestedBy'] as string,
    idempotencyKey: raw['idempotencyKey'] as string,
    windowStartIso,
    windowEndIso,
  };
}

export interface AttributionPlanRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<PrepareNativeAttributionPlanResponse | undefined>;
  save(plan: PrepareNativeAttributionPlanResponse, idempotencyKey: string): Promise<void>;
}

export class InMemoryAttributionPlanRepo implements AttributionPlanRepo {
  private readonly byKey = new Map<string, PrepareNativeAttributionPlanResponse>();

  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PrepareNativeAttributionPlanResponse | undefined> {
    return this.byKey.get(this.key(tenantId, idempotencyKey));
  }

  async save(plan: PrepareNativeAttributionPlanResponse, idempotencyKey: string): Promise<void> {
    this.byKey.set(this.key(plan.tenantId, idempotencyKey), plan);
  }
}

function buildItems(channels: AttributionChannel[]): AttributionPlanItem[] {
  const weight = Number((1 / channels.length).toFixed(6));
  return channels.map((channel) => ({ channel, weight }));
}

export interface PrepareNativeAttributionPlanDeps {
  repo: AttributionPlanRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function prepareNativeAttributionPlan(
  input: unknown,
  deps: PrepareNativeAttributionPlanDeps,
): Promise<PrepareNativeAttributionPlanResponse> {
  const req = validateRequest(input);
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  const existing = await deps.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
  if (existing !== undefined) {
    if (
      existing.materialId !== req.materialId ||
      existing.campaignId !== req.campaignId ||
      existing.windowStartIso !== req.windowStartIso ||
      existing.windowEndIso !== req.windowEndIso
    ) {
      throw new MaterialError(
        'DUPLICATE_IDEMPOTENCY_KEY_CONFLICT',
        'idempotencyKey already used with different request payload',
        { idempotencyKey: req.idempotencyKey },
      );
    }
    return { ...existing, idempotentReplay: true };
  }

  const plan: PrepareNativeAttributionPlanResponse = {
    planId: newId(),
    tenantId: req.tenantId,
    materialId: req.materialId,
    campaignId: req.campaignId,
    items: buildItems(req.channels),
    windowStartIso: req.windowStartIso,
    windowEndIso: req.windowEndIso,
    createdAtIso: now().toISOString(),
    idempotentReplay: false,
  };

  await deps.repo.save(plan, req.idempotencyKey);
  return plan;
}

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

export async function handler(input: unknown, deps: PrepareNativeAttributionPlanDeps): Promise<HandlerResult> {
  try {
    const plan = await prepareNativeAttributionPlan(input, deps);
    return { status: plan.idempotentReplay ? 200 : 201, body: { ok: true, data: plan } };
  } catch (err) {
    if (err instanceof MaterialError) {
      const status = err.code === 'DUPLICATE_IDEMPOTENCY_KEY_CONFLICT' ? 409 : 400;
      return {
        status,
        body: { ok: false, error: { code: err.code, message: err.message, details: err.details ?? null } },
      };
    }
    return {
      status: 500,
      body: { ok: false, error: { code: 'INTERNAL_ERROR', message: 'unexpected error' } },
    };
  }
}
