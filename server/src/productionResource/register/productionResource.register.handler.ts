import { randomUUID } from 'node:crypto';

export type ProductionResourceKind = 'machine' | 'labor' | 'tool' | 'fixture';

export interface ProductionResourceRegisterRequest {
  tenantId: string;
  code: string;
  name: string;
  kind: ProductionResourceKind;
  capacityPerHour: number;
  workshopId: string;
  enabled?: boolean;
  requestId?: string;
}

export interface ProductionResourceRecord {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  kind: ProductionResourceKind;
  capacityPerHour: number;
  workshopId: string;
  enabled: boolean;
  createdAt: string;
}

export interface ProductionResourceRegisterResponse {
  resource: ProductionResourceRecord;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_RESOURCE'
  | 'INTERNAL_ERROR';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

export interface ProductionResourceRepo {
  findByIdempotencyKey(
    tenantId: string,
    requestId: string,
  ): Promise<ProductionResourceRecord | undefined>;
  findByCode(
    tenantId: string,
    code: string,
  ): Promise<ProductionResourceRecord | undefined>;
  insert(
    record: ProductionResourceRecord,
    requestId: string | undefined,
  ): Promise<void>;
}

export class InMemoryProductionResourceRepo implements ProductionResourceRepo {
  private readonly byIdempotency = new Map<string, ProductionResourceRecord>();
  private readonly byCode = new Map<string, ProductionResourceRecord>();

  private idemKey(tenantId: string, requestId: string): string {
    return `${tenantId}::${requestId}`;
  }

  private codeKey(tenantId: string, code: string): string {
    return `${tenantId}::${code}`;
  }

  async findByIdempotencyKey(
    tenantId: string,
    requestId: string,
  ): Promise<ProductionResourceRecord | undefined> {
    return this.byIdempotency.get(this.idemKey(tenantId, requestId));
  }

  async findByCode(
    tenantId: string,
    code: string,
  ): Promise<ProductionResourceRecord | undefined> {
    return this.byCode.get(this.codeKey(tenantId, code));
  }

  async insert(
    record: ProductionResourceRecord,
    requestId: string | undefined,
  ): Promise<void> {
    this.byCode.set(this.codeKey(record.tenantId, record.code), record);
    if (requestId !== undefined) {
      this.byIdempotency.set(this.idemKey(record.tenantId, requestId), record);
    }
  }
}

const KINDS: readonly ProductionResourceKind[] = [
  'machine',
  'labor',
  'tool',
  'fixture',
];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isKind(value: unknown): value is ProductionResourceKind {
  return typeof value === 'string' && (KINDS as readonly string[]).includes(value);
}

export function validateRegisterRequest(
  input: unknown,
): Result<ProductionResourceRegisterRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required', details: { field: 'tenantId' } },
    };
  }
  if (!isNonEmptyString(raw.code)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'code is required', details: { field: 'code' } },
    };
  }
  if (!isNonEmptyString(raw.name)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'name is required', details: { field: 'name' } },
    };
  }
  if (!isKind(raw.kind)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `kind must be one of ${KINDS.join(', ')}`,
        details: { field: 'kind' },
      },
    };
  }
  if (
    typeof raw.capacityPerHour !== 'number' ||
    !Number.isFinite(raw.capacityPerHour) ||
    raw.capacityPerHour <= 0
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'capacityPerHour must be a positive number',
        details: { field: 'capacityPerHour' },
      },
    };
  }
  if (!isNonEmptyString(raw.workshopId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'workshopId is required', details: { field: 'workshopId' } },
    };
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'enabled must be boolean', details: { field: 'enabled' } },
    };
  }
  if (raw.requestId !== undefined && !isNonEmptyString(raw.requestId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'requestId must be a non-empty string', details: { field: 'requestId' } },
    };
  }

  return {
    ok: true,
    value: {
      tenantId: raw.tenantId.trim(),
      code: raw.code.trim(),
      name: raw.name.trim(),
      kind: raw.kind,
      capacityPerHour: raw.capacityPerHour,
      workshopId: raw.workshopId.trim(),
      enabled: raw.enabled === undefined ? true : raw.enabled,
      requestId: raw.requestId === undefined ? undefined : raw.requestId.trim(),
    },
  };
}

export interface RegisterDeps {
  repo: ProductionResourceRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function registerProductionResource(
  input: unknown,
  deps: RegisterDeps,
): Promise<Result<ProductionResourceRegisterResponse>> {
  const validated = validateRegisterRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  try {
    if (req.requestId !== undefined) {
      const replay = await deps.repo.findByIdempotencyKey(req.tenantId, req.requestId);
      if (replay !== undefined) {
        return { ok: true, value: { resource: replay, idempotentReplay: true } };
      }
    }

    const existing = await deps.repo.findByCode(req.tenantId, req.code);
    if (existing !== undefined) {
      return {
        ok: false,
        error: {
          code: 'DUPLICATE_RESOURCE',
          message: `resource code ${req.code} already exists`,
          details: { code: req.code, existingId: existing.id },
        },
      };
    }

    const record: ProductionResourceRecord = {
      id: newId(),
      tenantId: req.tenantId,
      code: req.code,
      name: req.name,
      kind: req.kind,
      capacityPerHour: req.capacityPerHour,
      workshopId: req.workshopId,
      enabled: req.enabled === undefined ? true : req.enabled,
      createdAt: now().toISOString(),
    };

    await deps.repo.insert(record, req.requestId);
    return { ok: true, value: { resource: record, idempotentReplay: false } };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message },
    };
  }
}

export interface HandlerContext {
  body: unknown;
}

export interface HandlerResponse {
  status: number;
  body: unknown;
}

export function createRegisterHandler(
  deps: RegisterDeps,
): (ctx: HandlerContext) => Promise<HandlerResponse> {
  return async (ctx: HandlerContext): Promise<HandlerResponse> => {
    const result = await registerProductionResource(ctx.body, deps);
    if (result.ok) {
      return {
        status: result.value.idempotentReplay ? 200 : 201,
        body: result.value,
      };
    }
    const statusByCode: Record<ErrorCode, number> = {
      INVALID_ARGUMENT: 400,
      DUPLICATE_RESOURCE: 409,
      INTERNAL_ERROR: 500,
    };
    return {
      status: statusByCode[result.error.code],
      body: { error: result.error },
    };
  };
}
