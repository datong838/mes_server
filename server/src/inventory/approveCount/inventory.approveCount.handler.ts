import { randomUUID } from 'node:crypto';

export type ApproveCountRequest = {
  tenantId: string;
  warehouseId: string;
  countId: string;
  approvedBy: string;
  idempotencyKey: string;
  remark?: string;
};

export type ApproveCountResponse = {
  countId: string;
  status: 'APPROVED';
  approvedBy: string;
  approvedAt: string;
  idempotencyKey: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENCY_MISMATCH';

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: ErrorCode; message: string };

export type CountRecord = {
  countId: string;
  tenantId: string;
  warehouseId: string;
  status: 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED';
  approvedBy?: string;
  approvedAt?: string;
};

export type IdempotencyRecord = {
  idempotencyKey: string;
  tenantId: string;
  countId: string;
  response: ApproveCountResponse;
};

export interface InventoryRepo {
  findCount(tenantId: string, warehouseId: string, countId: string): Promise<CountRecord | null>;
  saveCount(record: CountRecord): Promise<void>;
  findIdempotency(tenantId: string, idempotencyKey: string): Promise<IdempotencyRecord | null>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryInventoryRepo implements InventoryRepo {
  private readonly counts = new Map<string, CountRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  private countKey(tenantId: string, warehouseId: string, countId: string): string {
    return `${tenantId}::${warehouseId}::${countId}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findCount(tenantId: string, warehouseId: string, countId: string): Promise<CountRecord | null> {
    return this.counts.get(this.countKey(tenantId, warehouseId, countId)) ?? null;
  }

  async saveCount(record: CountRecord): Promise<void> {
    this.counts.set(this.countKey(record.tenantId, record.warehouseId, record.countId), { ...record });
  }

  async findIdempotency(tenantId: string, idempotencyKey: string): Promise<IdempotencyRecord | null> {
    return this.idempotency.get(this.idemKey(tenantId, idempotencyKey)) ?? null;
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(this.idemKey(record.tenantId, record.idempotencyKey), { ...record });
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateApproveCountRequest(input: unknown): HandlerResult<ApproveCountRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  const required: Array<keyof ApproveCountRequest> = [
    'tenantId',
    'warehouseId',
    'countId',
    'approvedBy',
    'idempotencyKey',
  ];
  for (const field of required) {
    if (!isNonEmptyString(raw[field])) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `field '${field}' is required and must be a non-empty string` };
    }
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: "field 'remark' must be a string when provided" };
  }
  return {
    ok: true,
    data: {
      tenantId: raw.tenantId as string,
      warehouseId: raw.warehouseId as string,
      countId: raw.countId as string,
      approvedBy: raw.approvedBy as string,
      idempotencyKey: raw.idempotencyKey as string,
      remark: raw.remark as string | undefined,
    },
  };
}

export class ApproveCountService {
  constructor(private readonly repo: InventoryRepo) {}

  async approve(req: ApproveCountRequest): Promise<HandlerResult<ApproveCountResponse>> {
    const existingIdem = await this.repo.findIdempotency(req.tenantId, req.idempotencyKey);
    if (existingIdem) {
      if (existingIdem.countId !== req.countId) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_MISMATCH',
          message: 'idempotency key already used for a different count',
        };
      }
      return { ok: true, data: existingIdem.response };
    }

    const record = await this.repo.findCount(req.tenantId, req.warehouseId, req.countId);
    if (!record) {
      return { ok: false, code: 'NOT_FOUND', message: 'inventory count not found' };
    }
    if (record.status === 'APPROVED') {
      const response: ApproveCountResponse = {
        countId: record.countId,
        status: 'APPROVED',
        approvedBy: record.approvedBy ?? req.approvedBy,
        approvedAt: record.approvedAt ?? new Date().toISOString(),
        idempotencyKey: req.idempotencyKey,
      };
      await this.repo.saveIdempotency({
        idempotencyKey: req.idempotencyKey,
        tenantId: req.tenantId,
        countId: req.countId,
        response,
      });
      return { ok: true, data: response };
    }
    if (record.status !== 'SUBMITTED') {
      return {
        ok: false,
        code: 'CONFLICT',
        message: `count in status '${record.status}' cannot be approved`,
      };
    }

    const approvedAt = new Date().toISOString();
    const updated: CountRecord = {
      ...record,
      status: 'APPROVED',
      approvedBy: req.approvedBy,
      approvedAt,
    };
    await this.repo.saveCount(updated);

    const response: ApproveCountResponse = {
      countId: updated.countId,
      status: 'APPROVED',
      approvedBy: req.approvedBy,
      approvedAt,
      idempotencyKey: req.idempotencyKey,
    };
    await this.repo.saveIdempotency({
      idempotencyKey: req.idempotencyKey,
      tenantId: req.tenantId,
      countId: req.countId,
      response,
    });
    return { ok: true, data: response };
  }
}

export class ApproveCountHandler {
  private readonly service: ApproveCountService;

  constructor(repo: InventoryRepo) {
    this.service = new ApproveCountService(repo);
  }

  async handle(input: unknown): Promise<HandlerResult<ApproveCountResponse>> {
    const validated = validateApproveCountRequest(input);
    if (!validated.ok) {
      return validated;
    }
    return this.service.approve(validated.data);
  }
}

export function createApproveCountHandler(repo?: InventoryRepo): ApproveCountHandler {
  return new ApproveCountHandler(repo ?? new InMemoryInventoryRepo());
}

export function newIdempotencyKey(): string {
  return randomUUID();
}
