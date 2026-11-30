import { randomUUID } from 'node:crypto';

export type ResourceKind = 'equipment' | 'material' | 'labor' | 'space';

export interface RecordActualObservationInput {
  tenantId: string;
  projectId: string;
  resourceId: string;
  resourceKind: ResourceKind;
  observedAt: string;
  quantity: number;
  unit: string;
  source: string;
  note?: string;
  idempotencyKey: string;
  operatorId: string;
}

export interface ActualObservationRecord {
  observationId: string;
  tenantId: string;
  projectId: string;
  resourceId: string;
  resourceKind: ResourceKind;
  observedAt: string;
  quantity: number;
  unit: string;
  source: string;
  note: string | null;
  idempotencyKey: string;
  operatorId: string;
  createdAt: string;
}

export interface RecordActualObservationResult {
  observation: ActualObservationRecord;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_QUANTITY'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_RESOURCE_KIND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export class ResourceObservationError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ResourceObservationError';
    this.code = code;
    this.details = details;
  }
}

export interface ActualObservationRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ActualObservationRecord | null>;
  insert(record: ActualObservationRecord): Promise<ActualObservationRecord>;
}

export class InMemoryActualObservationRepo implements ActualObservationRepo {
  private readonly byIdempotency = new Map<string, ActualObservationRecord>();

  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ActualObservationRecord | null> {
    return this.byIdempotency.get(this.key(tenantId, idempotencyKey)) ?? null;
  }

  async insert(record: ActualObservationRecord): Promise<ActualObservationRecord> {
    const k = this.key(record.tenantId, record.idempotencyKey);
    const existing = this.byIdempotency.get(k);
    if (existing) {
      return existing;
    }
    this.byIdempotency.set(k, record);
    return record;
  }
}

const RESOURCE_KINDS: readonly ResourceKind[] = ['equipment', 'material', 'labor', 'space'];

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ResourceObservationError('MISSING_FIELD', `field '${field}' is required and must be a non-empty string`, {
      field,
    });
  }
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new ResourceObservationError('INVALID_ARGUMENT', `field '${field}' must be a string when provided`, {
      field,
    });
  }
  return value;
}

export function validateInput(raw: unknown): RecordActualObservationInput {
  if (typeof raw !== 'object' || raw === null) {
    throw new ResourceObservationError('INVALID_ARGUMENT', 'input must be an object');
  }
  const obj = raw as Record<string, unknown>;

  const tenantId = requireString(obj.tenantId, 'tenantId');
  const projectId = requireString(obj.projectId, 'projectId');
  const resourceId = requireString(obj.resourceId, 'resourceId');
  const unit = requireString(obj.unit, 'unit');
  const source = requireString(obj.source, 'source');
  const idempotencyKey = requireString(obj.idempotencyKey, 'idempotencyKey');
  const operatorId = requireString(obj.operatorId, 'operatorId');

  const resourceKindRaw = requireString(obj.resourceKind, 'resourceKind');
  if (!RESOURCE_KINDS.includes(resourceKindRaw as ResourceKind)) {
    throw new ResourceObservationError(
      'INVALID_RESOURCE_KIND',
      `field 'resourceKind' must be one of ${RESOURCE_KINDS.join(', ')}`,
      { field: 'resourceKind', allowed: RESOURCE_KINDS },
    );
  }
  const resourceKind = resourceKindRaw as ResourceKind;

  const observedAtRaw = requireString(obj.observedAt, 'observedAt');
  const observedAtMs = Date.parse(observedAtRaw);
  if (Number.isNaN(observedAtMs)) {
    throw new ResourceObservationError('INVALID_TIMESTAMP', "field 'observedAt' must be an ISO-8601 timestamp", {
      field: 'observedAt',
    });
  }
  const observedAt = new Date(observedAtMs).toISOString();

  if (typeof obj.quantity !== 'number' || !Number.isFinite(obj.quantity) || obj.quantity <= 0) {
    throw new ResourceObservationError('INVALID_QUANTITY', "field 'quantity' must be a finite number greater than 0", {
      field: 'quantity',
    });
  }
  const quantity = obj.quantity;

  const note = optionalString(obj.note, 'note');

  return {
    tenantId,
    projectId,
    resourceId,
    resourceKind,
    observedAt,
    quantity,
    unit,
    source,
    note,
    idempotencyKey,
    operatorId,
  };
}

export interface RecordActualObservationDeps {
  repo: ActualObservationRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function recordActualObservation(
  raw: unknown,
  deps: RecordActualObservationDeps,
): Promise<RecordActualObservationResult> {
  const input = validateInput(raw);

  const existing = await deps.repo.findByIdempotencyKey(input.tenantId, input.idempotencyKey);
  if (existing) {
    const samePayload =
      existing.projectId === input.projectId &&
      existing.resourceId === input.resourceId &&
      existing.resourceKind === input.resourceKind &&
      existing.observedAt === input.observedAt &&
      existing.quantity === input.quantity &&
      existing.unit === input.unit &&
      existing.source === input.source;
    if (!samePayload) {
      throw new ResourceObservationError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey already used with a different payload',
        { idempotencyKey: input.idempotencyKey },
      );
    }
    return { observation: existing, idempotentReplay: true };
  }

  const now = deps.now ? deps.now() : new Date();
  // 2026-11-28 波末 strict 编译修：原写法 `deps.newId ? deps.newId() : randomUUID`
  // 两个分支类型不一致（string vs 函数）→ newId 推断成 string | (() => string)，
  // 下面 newId() 调用报 TS2349。统一为函数：有注入用注入，否则用 randomUUID。
  const newId = deps.newId ?? randomUUID;

  const record: ActualObservationRecord = {
    observationId: newId(),
    tenantId: input.tenantId,
    projectId: input.projectId,
    resourceId: input.resourceId,
    resourceKind: input.resourceKind,
    observedAt: input.observedAt,
    quantity: input.quantity,
    unit: input.unit,
    source: input.source,
    note: input.note ?? null,
    idempotencyKey: input.idempotencyKey,
    operatorId: input.operatorId,
    createdAt: now.toISOString(),
  };

  const inserted = await deps.repo.insert(record);
  return { observation: inserted, idempotentReplay: inserted.observationId !== record.observationId };
}

export interface HandlerResponse {
  status: number;
  body: Record<string, unknown>;
}

export async function handler(raw: unknown, deps: RecordActualObservationDeps): Promise<HandlerResponse> {
  try {
    const result = await recordActualObservation(raw, deps);
    return {
      status: result.idempotentReplay ? 200 : 201,
      body: {
        ok: true,
        idempotentReplay: result.idempotentReplay,
        observation: result.observation,
      },
    };
  } catch (err) {
    if (err instanceof ResourceObservationError) {
      const status = err.code === 'IDEMPOTENCY_CONFLICT' ? 409 : 400;
      return {
        status,
        body: { ok: false, code: err.code, message: err.message, details: err.details },
      };
    }
    return {
      status: 500,
      body: {
        ok: false,
        code: 'INTERNAL_ERROR' as ErrorCode,
        message: err instanceof Error ? err.message : 'unknown error',
      },
    };
  }
}
