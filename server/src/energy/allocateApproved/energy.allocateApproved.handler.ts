import { randomUUID } from 'node:crypto';

export type EnergyAllocateApprovedRequest = {
  readonly allocationId: string;
  readonly approverId: string;
  readonly approved: boolean;
  readonly comment?: string;
  readonly idempotencyKey: string;
};

export type EnergyAllocateApprovedResponse = {
  readonly allocationId: string;
  readonly status: 'APPROVED' | 'REJECTED';
  readonly approverId: string;
  readonly approvedAt: string;
  readonly idempotencyKey: string;
  readonly replayed: boolean;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: ErrorCode; readonly message: string };

export type AllocationRecord = {
  readonly allocationId: string;
  readonly status: 'PENDING' | 'APPROVED' | 'REJECTED';
  readonly approverId: string | null;
  readonly approvedAt: string | null;
};

export type IdempotencyRecord = {
  readonly idempotencyKey: string;
  readonly allocationId: string;
  readonly response: EnergyAllocateApprovedResponse;
};

export interface EnergyAllocateApprovedRepo {
  findAllocation(allocationId: string): Promise<AllocationRecord | null>;
  findIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | null>;
  saveApproval(
    allocationId: string,
    approverId: string,
    approved: boolean,
    approvedAt: string,
  ): Promise<AllocationRecord>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(
  input: unknown,
): HandlerResult<EnergyAllocateApprovedRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'payload must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.allocationId) || !UUID_RE.test(raw.allocationId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'allocationId must be a valid UUID' };
  }
  if (!isNonEmptyString(raw.approverId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'approverId is required' };
  }
  if (typeof raw.approved !== 'boolean') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'approved must be a boolean' };
  }
  if (raw.comment !== undefined && typeof raw.comment !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'comment must be a string when provided' };
  }
  if (typeof raw.comment === 'string' && raw.comment.length > 2000) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'comment exceeds 2000 characters' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }

  const request: EnergyAllocateApprovedRequest = {
    allocationId: raw.allocationId,
    approverId: raw.approverId,
    approved: raw.approved,
    idempotencyKey: raw.idempotencyKey,
    ...(typeof raw.comment === 'string' ? { comment: raw.comment } : {}),
  };
  return { ok: true, value: request };
}

export class EnergyAllocateApprovedService {
  constructor(
    private readonly repo: EnergyAllocateApprovedRepo,
    private readonly clock: Clock = systemClock,
  ) {}

  async execute(
    request: EnergyAllocateApprovedRequest,
  ): Promise<HandlerResult<EnergyAllocateApprovedResponse>> {
    const existing = await this.repo.findIdempotency(request.idempotencyKey);
    if (existing !== null) {
      if (existing.allocationId !== request.allocationId) {
        return {
          ok: false,
          code: 'CONFLICT',
          message: 'idempotencyKey already used for a different allocation',
        };
      }
      return { ok: true, value: { ...existing.response, replayed: true } };
    }

    const allocation = await this.repo.findAllocation(request.allocationId);
    if (allocation === null) {
      return { ok: false, code: 'NOT_FOUND', message: 'allocation not found' };
    }
    if (allocation.status !== 'PENDING') {
      return {
        ok: false,
        code: 'CONFLICT',
        message: `allocation already ${allocation.status.toLowerCase()}`,
      };
    }

    const approvedAt = this.clock.now().toISOString();
    const updated = await this.repo.saveApproval(
      request.allocationId,
      request.approverId,
      request.approved,
      approvedAt,
    );

    const response: EnergyAllocateApprovedResponse = {
      allocationId: updated.allocationId,
      status: updated.status === 'APPROVED' ? 'APPROVED' : 'REJECTED',
      approverId: request.approverId,
      approvedAt,
      idempotencyKey: request.idempotencyKey,
      replayed: false,
    };

    await this.repo.saveIdempotency({
      idempotencyKey: request.idempotencyKey,
      allocationId: request.allocationId,
      response,
    });

    return { ok: true, value: response };
  }
}

export class InMemoryEnergyAllocateApprovedRepo implements EnergyAllocateApprovedRepo {
  private readonly allocations = new Map<string, AllocationRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  seedAllocation(record: AllocationRecord): void {
    this.allocations.set(record.allocationId, record);
  }

  async findAllocation(allocationId: string): Promise<AllocationRecord | null> {
    return this.allocations.get(allocationId) ?? null;
  }

  async findIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | null> {
    return this.idempotency.get(idempotencyKey) ?? null;
  }

  async saveApproval(
    allocationId: string,
    approverId: string,
    approved: boolean,
    approvedAt: string,
  ): Promise<AllocationRecord> {
    const current = this.allocations.get(allocationId);
    if (current === undefined) {
      throw new Error(`allocation ${allocationId} disappeared during approval`);
    }
    const updated: AllocationRecord = {
      allocationId,
      status: approved ? 'APPROVED' : 'REJECTED',
      approverId,
      approvedAt,
    };
    this.allocations.set(allocationId, updated);
    return updated;
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.idempotencyKey, record);
  }
}

export function createEnergyAllocateApprovedHandler(
  repo: EnergyAllocateApprovedRepo,
  clock: Clock = systemClock,
): (input: unknown) => Promise<HandlerResult<EnergyAllocateApprovedResponse>> {
  const service = new EnergyAllocateApprovedService(repo, clock);
  return async (input: unknown) => {
    const validated = validate(input);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await service.execute(validated.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, code: 'INTERNAL', message };
    }
  };
}

export const energyAllocateApprovedHandler = createEnergyAllocateApprovedHandler(
  new InMemoryEnergyAllocateApprovedRepo(),
);

export function newAllocationId(): string {
  return randomUUID();
}
