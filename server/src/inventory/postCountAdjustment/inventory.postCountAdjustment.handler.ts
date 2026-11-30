import { randomUUID } from 'node:crypto';

export type CountAdjustmentLine = {
  sku: string;
  locationId: string;
  countedQty: number;
  systemQty: number;
};

export type PostCountAdjustmentInput = {
  tenantId: string;
  warehouseId: string;
  countId: string;
  idempotencyKey: string;
  lines: CountAdjustmentLine[];
  reason?: string;
  operatorId: string;
};

export type CountAdjustmentResultLine = {
  sku: string;
  locationId: string;
  countedQty: number;
  systemQty: number;
  deltaQty: number;
};

export type PostCountAdjustmentResult = {
  adjustmentId: string;
  countId: string;
  warehouseId: string;
  status: 'posted';
  lines: CountAdjustmentResultLine[];
  totalDeltaQty: number;
  postedAt: string;
  replayed: boolean;
};

export type InventoryErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export class InventoryError extends Error {
  readonly code: InventoryErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: InventoryErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'InventoryError';
    this.code = code;
    this.details = details;
  }
}

export type AdjustmentRecord = {
  adjustmentId: string;
  tenantId: string;
  warehouseId: string;
  countId: string;
  idempotencyKey: string;
  status: 'posted';
  lines: CountAdjustmentResultLine[];
  totalDeltaQty: number;
  postedAt: string;
};

export type InventoryRepo = {
  findByIdempotencyKey: (
    tenantId: string,
    idempotencyKey: string,
  ) => Promise<AdjustmentRecord | null>;
  findCount: (
    tenantId: string,
    warehouseId: string,
    countId: string,
  ) => Promise<{ countId: string; status: string } | null>;
  saveAdjustment: (record: AdjustmentRecord) => Promise<void>;
};

export type HandlerDeps = {
  repo: InventoryRepo;
  newId?: () => string;
  now?: () => Date;
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateInput(input: PostCountAdjustmentInput): void {
  if (input == null || typeof input !== 'object') {
    throw new InventoryError('INVALID_ARGUMENT', 'request body is required');
  }
  if (!isNonEmptyString(input.tenantId)) {
    throw new InventoryError('INVALID_ARGUMENT', 'tenantId is required');
  }
  if (!isNonEmptyString(input.warehouseId)) {
    throw new InventoryError('INVALID_ARGUMENT', 'warehouseId is required');
  }
  if (!isNonEmptyString(input.countId)) {
    throw new InventoryError('INVALID_ARGUMENT', 'countId is required');
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    throw new InventoryError('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (!isNonEmptyString(input.operatorId)) {
    throw new InventoryError('INVALID_ARGUMENT', 'operatorId is required');
  }
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw new InventoryError('INVALID_ARGUMENT', 'lines must be a non-empty array');
  }
  const seen = new Set<string>();
  for (const line of input.lines) {
    if (line == null || typeof line !== 'object') {
      throw new InventoryError('INVALID_ARGUMENT', 'line must be an object');
    }
    if (!isNonEmptyString(line.sku)) {
      throw new InventoryError('INVALID_ARGUMENT', 'line.sku is required');
    }
    if (!isNonEmptyString(line.locationId)) {
      throw new InventoryError('INVALID_ARGUMENT', 'line.locationId is required');
    }
    if (!isFiniteNumber(line.countedQty) || line.countedQty < 0) {
      throw new InventoryError('INVALID_ARGUMENT', 'line.countedQty must be a non-negative number');
    }
    if (!isFiniteNumber(line.systemQty) || line.systemQty < 0) {
      throw new InventoryError('INVALID_ARGUMENT', 'line.systemQty must be a non-negative number');
    }
    const key = `${line.sku}::${line.locationId}`;
    if (seen.has(key)) {
      throw new InventoryError('INVALID_ARGUMENT', 'duplicate sku/location line', {
        sku: line.sku,
        locationId: line.locationId,
      });
    }
    seen.add(key);
  }
  if (input.reason !== undefined && typeof input.reason !== 'string') {
    throw new InventoryError('INVALID_ARGUMENT', 'reason must be a string when provided');
  }
}

export async function postCountAdjustment(
  input: PostCountAdjustmentInput,
  deps: HandlerDeps,
): Promise<PostCountAdjustmentResult> {
  validateInput(input);

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  const existing = await deps.repo.findByIdempotencyKey(input.tenantId, input.idempotencyKey);
  if (existing) {
    return {
      adjustmentId: existing.adjustmentId,
      countId: existing.countId,
      warehouseId: existing.warehouseId,
      status: existing.status,
      lines: existing.lines,
      totalDeltaQty: existing.totalDeltaQty,
      postedAt: existing.postedAt,
      replayed: true,
    };
  }

  const count = await deps.repo.findCount(input.tenantId, input.warehouseId, input.countId);
  if (!count) {
    throw new InventoryError('NOT_FOUND', 'count not found', { countId: input.countId });
  }
  if (count.status === 'posted') {
    throw new InventoryError('CONFLICT', 'count already posted', { countId: input.countId });
  }

  const lines: CountAdjustmentResultLine[] = input.lines.map((line) => ({
    sku: line.sku,
    locationId: line.locationId,
    countedQty: line.countedQty,
    systemQty: line.systemQty,
    deltaQty: line.countedQty - line.systemQty,
  }));

  const totalDeltaQty = lines.reduce((sum, line) => sum + line.deltaQty, 0);
  const postedAt = now().toISOString();
  const record: AdjustmentRecord = {
    adjustmentId: newId(),
    tenantId: input.tenantId,
    warehouseId: input.warehouseId,
    countId: input.countId,
    idempotencyKey: input.idempotencyKey,
    status: 'posted',
    lines,
    totalDeltaQty,
    postedAt,
  };

  await deps.repo.saveAdjustment(record);

  return {
    adjustmentId: record.adjustmentId,
    countId: record.countId,
    warehouseId: record.warehouseId,
    status: record.status,
    lines: record.lines,
    totalDeltaQty: record.totalDeltaQty,
    postedAt: record.postedAt,
    replayed: false,
  };
}

export function createInMemoryInventoryRepo(): InventoryRepo {
  const byIdempotency = new Map<string, AdjustmentRecord>();
  const counts = new Map<string, { countId: string; status: string }>();

  return {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      return byIdempotency.get(`${tenantId}::${idempotencyKey}`) ?? null;
    },
    async findCount(tenantId, warehouseId, countId) {
      return counts.get(`${tenantId}::${warehouseId}::${countId}`) ?? null;
    },
    async saveAdjustment(record) {
      byIdempotency.set(`${record.tenantId}::${record.idempotencyKey}`, record);
      counts.set(`${record.tenantId}::${record.warehouseId}::${record.countId}`, {
        countId: record.countId,
        status: 'posted',
      });
    },
  };
}

export function seedCount(
  repo: InventoryRepo,
  tenantId: string,
  warehouseId: string,
  countId: string,
  status: string,
): void {
  const target = repo as InventoryRepo & {
    __seedCount?: (t: string, w: string, c: string, s: string) => void;
  };
  if (typeof target.__seedCount === 'function') {
    target.__seedCount(tenantId, warehouseId, countId, status);
  }
}
