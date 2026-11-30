import { randomUUID } from 'node:crypto';

export type ResourcePoolKind = 'compute' | 'storage' | 'network';

export interface RegisterResourcePoolInput {
  tenantId: string;
  poolName: string;
  kind: ResourcePoolKind;
  region: string;
  capacity: number;
  idempotencyKey: string;
}

export interface ResourcePoolRecord {
  poolId: string;
  tenantId: string;
  poolName: string;
  kind: ResourcePoolKind;
  region: string;
  capacity: number;
  status: 'active';
  createdAt: string;
}

export interface RegisterResourcePoolResult {
  pool: ResourcePoolRecord;
  created: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'DUPLICATE_POOL'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface ResourcePoolRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ResourcePoolRecord | null>;
  findByTenantAndName(tenantId: string, poolName: string): Promise<ResourcePoolRecord | null>;
  insert(record: ResourcePoolRecord, idempotencyKey: string): Promise<void>;
}

export class InMemoryResourcePoolRepo implements ResourcePoolRepo {
  private readonly byIdempotency = new Map<string, ResourcePoolRecord>();
  private readonly byName = new Map<string, ResourcePoolRecord>();

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  private nameKey(tenantId: string, poolName: string): string {
    return `${tenantId}::${poolName}`;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ResourcePoolRecord | null> {
    return this.byIdempotency.get(this.idemKey(tenantId, idempotencyKey)) ?? null;
  }

  async findByTenantAndName(
    tenantId: string,
    poolName: string,
  ): Promise<ResourcePoolRecord | null> {
    return this.byName.get(this.nameKey(tenantId, poolName)) ?? null;
  }

  async insert(record: ResourcePoolRecord, idempotencyKey: string): Promise<void> {
    this.byIdempotency.set(this.idemKey(record.tenantId, idempotencyKey), record);
    this.byName.set(this.nameKey(record.tenantId, record.poolName), record);
  }
}

const KINDS: readonly ResourcePoolKind[] = ['compute', 'storage', 'network'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(input: unknown): HandlerResponse<RegisterResourcePoolInput> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'payload must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  for (const field of ['tenantId', 'poolName', 'kind', 'region', 'idempotencyKey']) {
    if (!isNonEmptyString(raw[field])) {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    return {
      ok: false,
      error: { code: 'MISSING_FIELD', message: 'required fields missing or empty', details: { missing } },
    };
  }
  const kind = raw['kind'] as string;
  if (!KINDS.includes(kind as ResourcePoolKind)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `kind must be one of ${KINDS.join(', ')}`,
        details: { kind },
      },
    };
  }
  const capacity = raw['capacity'];
  if (typeof capacity !== 'number' || !Number.isFinite(capacity) || capacity <= 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'capacity must be a positive finite number',
        details: { capacity: capacity ?? null },
      },
    };
  }
  return {
    ok: true,
    data: {
      tenantId: (raw['tenantId'] as string).trim(),
      poolName: (raw['poolName'] as string).trim(),
      kind: kind as ResourcePoolKind,
      region: (raw['region'] as string).trim(),
      capacity,
      idempotencyKey: (raw['idempotencyKey'] as string).trim(),
    },
  };
}

export class ResourcePoolRegisterService {
  constructor(private readonly repo: ResourcePoolRepo) {}

  async register(input: RegisterResourcePoolInput): Promise<HandlerResponse<RegisterResourcePoolResult>> {
    const existingByIdem = await this.repo.findByIdempotencyKey(input.tenantId, input.idempotencyKey);
    if (existingByIdem) {
      return { ok: true, data: { pool: existingByIdem, created: false } };
    }
    const existingByName = await this.repo.findByTenantAndName(input.tenantId, input.poolName);
    if (existingByName) {
      return {
        ok: false,
        error: {
          code: 'DUPLICATE_POOL',
          message: 'resource pool with same name already exists for tenant',
          details: { poolName: input.poolName, existingPoolId: existingByName.poolId },
        },
      };
    }
    const record: ResourcePoolRecord = {
      poolId: randomUUID(),
      tenantId: input.tenantId,
      poolName: input.poolName,
      kind: input.kind,
      region: input.region,
      capacity: input.capacity,
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    await this.repo.insert(record, input.idempotencyKey);
    return { ok: true, data: { pool: record, created: true } };
  }
}

export function createResourcePoolRegisterHandler(
  repo: ResourcePoolRepo = new InMemoryResourcePoolRepo(),
): (payload: unknown) => Promise<HandlerResponse<RegisterResourcePoolResult>> {
  const service = new ResourcePoolRegisterService(repo);
  return async (payload: unknown) => {
    const validated = validate(payload);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await service.register(validated.data);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'unexpected failure while registering resource pool',
          details: { reason: err instanceof Error ? err.message : String(err) },
        },
      };
    }
  };
}

export const resourcePoolRegisterHandler = createResourcePoolRegisterHandler();
