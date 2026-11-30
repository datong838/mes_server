import { createHash } from 'node:crypto';

export type DimensionKey = 'warehouse' | 'location' | 'lot' | 'sku';

export interface ReconcileDimensionAvailabilityRequest {
  readonly tenantId: string;
  readonly dimension: DimensionKey;
  readonly dimensionValues: readonly string[];
  readonly idempotencyKey: string;
  readonly dryRun?: boolean;
}

export interface DimensionAvailabilityRow {
  readonly dimension: DimensionKey;
  readonly dimensionValue: string;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
  readonly reconciled: boolean;
}

export interface ReconcileDimensionAvailabilityResponse {
  readonly tenantId: string;
  readonly dimension: DimensionKey;
  readonly rows: readonly DimensionAvailabilityRow[];
  readonly totalAvailable: number;
  readonly idempotentReplay: boolean;
  readonly reconciledAt: string;
}

export type InventoryErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_TENANT'
  | 'UNSUPPORTED_DIMENSION'
  | 'EMPTY_DIMENSION_VALUES'
  | 'MISSING_IDEMPOTENCY_KEY'
  | 'IDEMPOTENCY_CONFLICT';

export class InventoryError extends Error {
  public readonly code: InventoryErrorCode;
  public readonly details?: Record<string, unknown>;

  public constructor(code: InventoryErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'InventoryError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export interface StockSnapshotRecord {
  readonly tenantId: string;
  readonly dimension: DimensionKey;
  readonly dimensionValue: string;
  readonly onHand: number;
  readonly reserved: number;
}

export interface StockSnapshotRepo {
  listByDimension(
    tenantId: string,
    dimension: DimensionKey,
    dimensionValues: readonly string[],
  ): Promise<readonly StockSnapshotRecord[]>;
}

export interface IdempotencyStore {
  get(tenantId: string, idempotencyKey: string): Promise<ReconcileDimensionAvailabilityResponse | undefined>;
  put(
    tenantId: string,
    idempotencyKey: string,
    requestFingerprint: string,
    response: ReconcileDimensionAvailabilityResponse,
  ): Promise<void>;
  getFingerprint(tenantId: string, idempotencyKey: string): Promise<string | undefined>;
}

export class InMemoryStockSnapshotRepo implements StockSnapshotRepo {
  private readonly records: readonly StockSnapshotRecord[];

  public constructor(records: readonly StockSnapshotRecord[]) {
    this.records = records;
  }

  public async listByDimension(
    tenantId: string,
    dimension: DimensionKey,
    dimensionValues: readonly string[],
  ): Promise<readonly StockSnapshotRecord[]> {
    const wanted = new Set(dimensionValues);
    return this.records.filter(
      (r) => r.tenantId === tenantId && r.dimension === dimension && wanted.has(r.dimensionValue),
    );
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly responses = new Map<string, ReconcileDimensionAvailabilityResponse>();
  private readonly fingerprints = new Map<string, string>();

  private static key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  public async get(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ReconcileDimensionAvailabilityResponse | undefined> {
    return this.responses.get(InMemoryIdempotencyStore.key(tenantId, idempotencyKey));
  }

  public async getFingerprint(tenantId: string, idempotencyKey: string): Promise<string | undefined> {
    return this.fingerprints.get(InMemoryIdempotencyStore.key(tenantId, idempotencyKey));
  }

  public async put(
    tenantId: string,
    idempotencyKey: string,
    requestFingerprint: string,
    response: ReconcileDimensionAvailabilityResponse,
  ): Promise<void> {
    const k = InMemoryIdempotencyStore.key(tenantId, idempotencyKey);
    this.responses.set(k, response);
    this.fingerprints.set(k, requestFingerprint);
  }
}

const SUPPORTED_DIMENSIONS: readonly DimensionKey[] = ['warehouse', 'location', 'lot', 'sku'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isDimensionKey(value: unknown): value is DimensionKey {
  return typeof value === 'string' && (SUPPORTED_DIMENSIONS as readonly string[]).includes(value);
}

function fingerprintRequest(req: ReconcileDimensionAvailabilityRequest): string {
  const normalized = JSON.stringify({
    tenantId: req.tenantId,
    dimension: req.dimension,
    dimensionValues: [...req.dimensionValues].sort(),
    dryRun: req.dryRun === true,
  });
  return createHash('sha256').update(normalized).digest('hex');
}

export function validateRequest(input: unknown): ReconcileDimensionAvailabilityRequest {
  if (typeof input !== 'object' || input === null) {
    throw new InventoryError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw['tenantId'])) {
    throw new InventoryError('MISSING_TENANT', 'tenantId is required');
  }
  if (!isDimensionKey(raw['dimension'])) {
    throw new InventoryError('UNSUPPORTED_DIMENSION', 'dimension must be one of warehouse|location|lot|sku', {
      dimension: raw['dimension'],
    });
  }
  const values = raw['dimensionValues'];
  if (!Array.isArray(values) || values.length === 0) {
    throw new InventoryError('EMPTY_DIMENSION_VALUES', 'dimensionValues must be a non-empty array');
  }
  const dimensionValues: string[] = [];
  for (const v of values) {
    if (!isNonEmptyString(v)) {
      throw new InventoryError('INVALID_ARGUMENT', 'dimensionValues must contain non-empty strings');
    }
    dimensionValues.push(v.trim());
  }
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    throw new InventoryError('MISSING_IDEMPOTENCY_KEY', 'idempotencyKey is required');
  }
  const dryRunRaw = raw['dryRun'];
  if (dryRunRaw !== undefined && typeof dryRunRaw !== 'boolean') {
    throw new InventoryError('INVALID_ARGUMENT', 'dryRun must be a boolean when provided');
  }

  const req: ReconcileDimensionAvailabilityRequest = {
    tenantId: raw['tenantId'].trim(),
    dimension: raw['dimension'],
    dimensionValues,
    idempotencyKey: raw['idempotencyKey'].trim(),
    ...(dryRunRaw === undefined ? {} : { dryRun: dryRunRaw }),
  };
  return req;
}

export interface ReconcileDimensionAvailabilityDeps {
  readonly repo: StockSnapshotRepo;
  readonly idempotency: IdempotencyStore;
  readonly now?: () => Date;
}

export class ReconcileDimensionAvailabilityService {
  private readonly repo: StockSnapshotRepo;
  private readonly idempotency: IdempotencyStore;
  private readonly now: () => Date;

  public constructor(deps: ReconcileDimensionAvailabilityDeps) {
    this.repo = deps.repo;
    this.idempotency = deps.idempotency;
    this.now = deps.now ?? (() => new Date());
  }

  public async reconcile(
    req: ReconcileDimensionAvailabilityRequest,
  ): Promise<ReconcileDimensionAvailabilityResponse> {
    const fingerprint = fingerprintRequest(req);
    const existing = await this.idempotency.get(req.tenantId, req.idempotencyKey);
    if (existing !== undefined) {
      const existingFingerprint = await this.idempotency.getFingerprint(
        req.tenantId,
        req.idempotencyKey,
      );
      if (existingFingerprint !== undefined && existingFingerprint !== fingerprint) {
        throw new InventoryError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey reused with different request payload',
          { idempotencyKey: req.idempotencyKey },
        );
      }
      return { ...existing, idempotentReplay: true };
    }

    const records = await this.repo.listByDimension(
      req.tenantId,
      req.dimension,
      req.dimensionValues,
    );

    const byValue = new Map<string, { onHand: number; reserved: number }>();
    for (const value of req.dimensionValues) {
      byValue.set(value, { onHand: 0, reserved: 0 });
    }
    for (const record of records) {
      const bucket = byValue.get(record.dimensionValue);
      if (bucket === undefined) {
        continue;
      }
      bucket.onHand += record.onHand;
      bucket.reserved += record.reserved;
    }

    const rows: DimensionAvailabilityRow[] = req.dimensionValues.map((value) => {
      const bucket = byValue.get(value) ?? { onHand: 0, reserved: 0 };
      const available = bucket.onHand - bucket.reserved;
      return {
        dimension: req.dimension,
        dimensionValue: value,
        onHand: bucket.onHand,
        reserved: bucket.reserved,
        available,
        reconciled: true,
      };
    });

    const totalAvailable = rows.reduce((sum, row) => sum + row.available, 0);
    const response: ReconcileDimensionAvailabilityResponse = {
      tenantId: req.tenantId,
      dimension: req.dimension,
      rows,
      totalAvailable,
      idempotentReplay: false,
      reconciledAt: this.now().toISOString(),
    };

    if (req.dryRun !== true) {
      await this.idempotency.put(req.tenantId, req.idempotencyKey, fingerprint, response);
    }

    return response;
  }
}

export interface HandlerResult {
  readonly status: number;
  readonly body: ReconcileDimensionAvailabilityResponse | { error: InventoryErrorCode; message: string; details?: Record<string, unknown> };
}

export class ReconcileDimensionAvailabilityHandler {
  private readonly service: ReconcileDimensionAvailabilityService;

  public constructor(service: ReconcileDimensionAvailabilityService) {
    this.service = service;
  }

  public async handle(input: unknown): Promise<HandlerResult> {
    try {
      const req = validateRequest(input);
      const body = await this.service.reconcile(req);
      return { status: 200, body };
    } catch (err) {
      if (err instanceof InventoryError) {
        const status = err.code === 'IDEMPOTENCY_CONFLICT' ? 409 : 400;
        return {
          status,
          body: {
            error: err.code,
            message: err.message,
            ...(err.details === undefined ? {} : { details: err.details }),
          },
        };
      }
      throw err;
    }
  }
}

export function createReconcileDimensionAvailabilityHandler(
  deps: ReconcileDimensionAvailabilityDeps,
): ReconcileDimensionAvailabilityHandler {
  return new ReconcileDimensionAvailabilityHandler(new ReconcileDimensionAvailabilityService(deps));
}
