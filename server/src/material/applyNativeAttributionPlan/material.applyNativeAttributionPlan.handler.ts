import { randomUUID } from 'node:crypto';

export type ApiErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENT_REPLAY'
  | 'INTERNAL';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface ApiResult<T> {
  ok: boolean;
  data?: T;
  error?: ApiError;
}

export interface AttributionPlanItem {
  materialId: string;
  nativeChannel: string;
  weight: number;
}

export interface ApplyNativeAttributionPlanRequest {
  requestId: string;
  tenantId: string;
  operatorId: string;
  planName: string;
  items: AttributionPlanItem[];
}

export interface ApplyNativeAttributionPlanResponse {
  planId: string;
  tenantId: string;
  planName: string;
  itemCount: number;
  totalWeight: number;
  appliedAt: string;
  idempotentReplay: boolean;
}

export interface AttributionPlanRecord {
  planId: string;
  requestId: string;
  tenantId: string;
  operatorId: string;
  planName: string;
  items: AttributionPlanItem[];
  totalWeight: number;
  appliedAt: string;
}

export interface AttributionPlanRepo {
  findByRequestId(tenantId: string, requestId: string): Promise<AttributionPlanRecord | undefined>;
  insert(record: AttributionPlanRecord): Promise<void>;
}

export class InMemoryAttributionPlanRepo implements AttributionPlanRepo {
  private readonly byRequestId = new Map<string, AttributionPlanRecord>();

  private key(tenantId: string, requestId: string): string {
    return `${tenantId}::${requestId}`;
  }

  async findByRequestId(tenantId: string, requestId: string): Promise<AttributionPlanRecord | undefined> {
    return this.byRequestId.get(this.key(tenantId, requestId));
  }

  async insert(record: AttributionPlanRecord): Promise<void> {
    const k = this.key(record.tenantId, record.requestId);
    if (this.byRequestId.has(k)) {
      throw new Error(`duplicate requestId: ${record.requestId}`);
    }
    this.byRequestId.set(k, record);
  }
}

const MAX_ITEMS = 500;
const MAX_WEIGHT = 1_000_000;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function fail(code: ApiErrorCode, message: string, details?: Record<string, unknown>): ApiResult<never> {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

function validateRequest(input: unknown): ApiResult<ApplyNativeAttributionPlanRequest> {
  if (typeof input !== 'object' || input === null) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.requestId)) {
    return fail('INVALID_ARGUMENT', 'requestId is required');
  }
  if (!isNonEmptyString(raw.tenantId)) {
    return fail('INVALID_ARGUMENT', 'tenantId is required');
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return fail('INVALID_ARGUMENT', 'operatorId is required');
  }
  if (!isNonEmptyString(raw.planName)) {
    return fail('INVALID_ARGUMENT', 'planName is required');
  }
  if (!Array.isArray(raw.items) || raw.items.length === 0) {
    return fail('INVALID_ARGUMENT', 'items must be a non-empty array');
  }
  if (raw.items.length > MAX_ITEMS) {
    return fail('INVALID_ARGUMENT', `items exceeds max size ${MAX_ITEMS}`, { maxItems: MAX_ITEMS });
  }

  const items: AttributionPlanItem[] = [];
  const seenMaterial = new Set<string>();
  for (let i = 0; i < raw.items.length; i += 1) {
    const entry = raw.items[i];
    if (typeof entry !== 'object' || entry === null) {
      return fail('INVALID_ARGUMENT', `items[${i}] must be an object`, { index: i });
    }
    const item = entry as Record<string, unknown>;
    if (!isNonEmptyString(item.materialId)) {
      return fail('INVALID_ARGUMENT', `items[${i}].materialId is required`, { index: i });
    }
    if (!isNonEmptyString(item.nativeChannel)) {
      return fail('INVALID_ARGUMENT', `items[${i}].nativeChannel is required`, { index: i });
    }
    if (typeof item.weight !== 'number' || !Number.isFinite(item.weight) || item.weight <= 0) {
      return fail('INVALID_ARGUMENT', `items[${i}].weight must be a positive number`, { index: i });
    }
    if (item.weight > MAX_WEIGHT) {
      return fail('INVALID_ARGUMENT', `items[${i}].weight exceeds max ${MAX_WEIGHT}`, { index: i });
    }
    if (seenMaterial.has(item.materialId)) {
      return fail('INVALID_ARGUMENT', `duplicate materialId in items: ${item.materialId}`, {
        index: i,
        materialId: item.materialId,
      });
    }
    seenMaterial.add(item.materialId);
    items.push({
      materialId: item.materialId,
      nativeChannel: item.nativeChannel,
      weight: item.weight,
    });
  }

  return {
    ok: true,
    data: {
      requestId: raw.requestId,
      tenantId: raw.tenantId,
      operatorId: raw.operatorId,
      planName: raw.planName,
      items,
    },
  };
}

export interface ApplyNativeAttributionPlanDeps {
  repo: AttributionPlanRepo;
  now?: () => Date;
  generatePlanId?: () => string;
}

export class ApplyNativeAttributionPlanService {
  private readonly repo: AttributionPlanRepo;
  private readonly now: () => Date;
  private readonly generatePlanId: () => string;

  constructor(deps: ApplyNativeAttributionPlanDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.generatePlanId = deps.generatePlanId ?? (() => `plan_${randomUUID()}`);
  }

  async execute(req: ApplyNativeAttributionPlanRequest): Promise<ApiResult<ApplyNativeAttributionPlanResponse>> {
    const existing = await this.repo.findByRequestId(req.tenantId, req.requestId);
    if (existing) {
      return {
        ok: true,
        data: {
          planId: existing.planId,
          tenantId: existing.tenantId,
          planName: existing.planName,
          itemCount: existing.items.length,
          totalWeight: existing.totalWeight,
          appliedAt: existing.appliedAt,
          idempotentReplay: true,
        },
      };
    }

    const totalWeight = req.items.reduce((acc, it) => acc + it.weight, 0);
    const appliedAt = this.now().toISOString();
    const record: AttributionPlanRecord = {
      planId: this.generatePlanId(),
      requestId: req.requestId,
      tenantId: req.tenantId,
      operatorId: req.operatorId,
      planName: req.planName,
      items: req.items.map((it) => ({ ...it })),
      totalWeight,
      appliedAt,
    };

    try {
      await this.repo.insert(record);
    } catch (err) {
      const raced = await this.repo.findByRequestId(req.tenantId, req.requestId);
      if (raced) {
        return {
          ok: true,
          data: {
            planId: raced.planId,
            tenantId: raced.tenantId,
            planName: raced.planName,
            itemCount: raced.items.length,
            totalWeight: raced.totalWeight,
            appliedAt: raced.appliedAt,
            idempotentReplay: true,
          },
        };
      }
      const message = err instanceof Error ? err.message : 'unknown persistence error';
      return fail('INTERNAL', 'failed to persist attribution plan', { message });
    }

    return {
      ok: true,
      data: {
        planId: record.planId,
        tenantId: record.tenantId,
        planName: record.planName,
        itemCount: record.items.length,
        totalWeight: record.totalWeight,
        appliedAt: record.appliedAt,
        idempotentReplay: false,
      },
    };
  }
}

export interface HandlerContext {
  service: ApplyNativeAttributionPlanService;
}

export function createApplyNativeAttributionPlanHandler(
  ctx: HandlerContext,
): (input: unknown) => Promise<ApiResult<ApplyNativeAttributionPlanResponse>> {
  return async (input: unknown) => {
    const validated = validateRequest(input);
    if (!validated.ok || !validated.data) {
      // 校验结果的失败/成功由运行时字段决定，跨泛型直接 as 会被 TS 拒，经 unknown 显式转
    return validated as unknown as ApiResult<ApplyNativeAttributionPlanResponse>;
    }
    return ctx.service.execute(validated.data);
  };
}

export const apiId = 'material.applyNativeAttributionPlan' as const;
