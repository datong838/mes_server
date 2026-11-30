import { randomUUID } from 'node:crypto';

export type ApproveErrorCode =
  | 'INVALID_ARGUMENT'
  | 'FUND_PLAN_NOT_FOUND'
  | 'INVALID_STATUS'
  | 'ALREADY_APPROVED'
  | 'CONFLICT';

export interface ApproveRequest {
  fundPlanId: string;
  approverId: string;
  comment?: string;
  idempotencyKey: string;
}

export interface ApproveResponse {
  fundPlanId: string;
  status: 'APPROVED';
  approverId: string;
  approvedAt: string;
  idempotencyKey: string;
}

export interface FundPlanRecord {
  id: string;
  status: 'DRAFT' | 'PENDING' | 'APPROVED' | 'REJECTED';
  approverId: string | null;
  approvedAt: string | null;
  idempotencyKey: string | null;
}

export class ApproveError extends Error {
  readonly code: ApproveErrorCode;
  constructor(code: ApproveErrorCode, message: string) {
    super(message);
    this.name = 'ApproveError';
    this.code = code;
  }
}

export interface FundPlanRepo {
  findById(id: string): Promise<FundPlanRecord | null>;
  findByIdempotencyKey(key: string): Promise<FundPlanRecord | null>;
  markApproved(
    id: string,
    approverId: string,
    approvedAt: string,
    idempotencyKey: string,
  ): Promise<FundPlanRecord>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export class InMemoryFundPlanRepo implements FundPlanRepo {
  private readonly store = new Map<string, FundPlanRecord>();

  seed(record: FundPlanRecord): void {
    this.store.set(record.id, { ...record });
  }

  async findById(id: string): Promise<FundPlanRecord | null> {
    const found = this.store.get(id);
    return found ? { ...found } : null;
  }

  async findByIdempotencyKey(key: string): Promise<FundPlanRecord | null> {
    for (const record of this.store.values()) {
      if (record.idempotencyKey === key) {
        return { ...record };
      }
    }
    return null;
  }

  async markApproved(
    id: string,
    approverId: string,
    approvedAt: string,
    idempotencyKey: string,
  ): Promise<FundPlanRecord> {
    const current = this.store.get(id);
    if (!current) {
      throw new ApproveError('FUND_PLAN_NOT_FOUND', `fund plan ${id} not found`);
    }
    const updated: FundPlanRecord = {
      ...current,
      status: 'APPROVED',
      approverId,
      approvedAt,
      idempotencyKey,
    };
    this.store.set(id, updated);
    return { ...updated };
  }
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

export function validateApproveRequest(input: unknown): ApproveRequest {
  if (typeof input !== 'object' || input === null) {
    throw new ApproveError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.fundPlanId)) {
    throw new ApproveError('INVALID_ARGUMENT', 'fundPlanId is required');
  }
  if (!isNonEmptyString(raw.approverId)) {
    throw new ApproveError('INVALID_ARGUMENT', 'approverId is required');
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    throw new ApproveError('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (raw.comment !== undefined && typeof raw.comment !== 'string') {
    throw new ApproveError('INVALID_ARGUMENT', 'comment must be a string');
  }
  return {
    fundPlanId: raw.fundPlanId.trim(),
    approverId: raw.approverId.trim(),
    idempotencyKey: raw.idempotencyKey.trim(),
    ...(typeof raw.comment === 'string' ? { comment: raw.comment } : {}),
  };
}

export class FundPlanApproveService {
  constructor(
    private readonly repo: FundPlanRepo,
    private readonly clock: Clock,
  ) {}

  async approve(req: ApproveRequest): Promise<ApproveResponse> {
    const existingByKey = await this.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existingByKey) {
      if (existingByKey.id !== req.fundPlanId) {
        throw new ApproveError(
          'CONFLICT',
          'idempotencyKey already used for another fund plan',
        );
      }
      return this.toResponse(existingByKey);
    }

    const record = await this.repo.findById(req.fundPlanId);
    if (!record) {
      throw new ApproveError(
        'FUND_PLAN_NOT_FOUND',
        `fund plan ${req.fundPlanId} not found`,
      );
    }
    if (record.status === 'APPROVED') {
      throw new ApproveError('ALREADY_APPROVED', 'fund plan already approved');
    }
    if (record.status !== 'PENDING') {
      throw new ApproveError(
        'INVALID_STATUS',
        `fund plan status ${record.status} cannot be approved`,
      );
    }

    const approvedAt = this.clock.now().toISOString();
    const updated = await this.repo.markApproved(
      req.fundPlanId,
      req.approverId,
      approvedAt,
      req.idempotencyKey,
    );
    return this.toResponse(updated);
  }

  private toResponse(record: FundPlanRecord): ApproveResponse {
    if (
      record.status !== 'APPROVED' ||
      record.approverId === null ||
      record.approvedAt === null ||
      record.idempotencyKey === null
    ) {
      throw new ApproveError('CONFLICT', 'inconsistent approved record');
    }
    return {
      fundPlanId: record.id,
      status: 'APPROVED',
      approverId: record.approverId,
      approvedAt: record.approvedAt,
      idempotencyKey: record.idempotencyKey,
    };
  }
}

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

export class FundPlanApproveHandler {
  constructor(private readonly service: FundPlanApproveService) {}

  async handle(input: unknown): Promise<HandlerResult> {
    try {
      const req = validateApproveRequest(input);
      const resp = await this.service.approve(req);
      return { status: 200, body: { ok: true, data: resp } };
    } catch (err) {
      if (err instanceof ApproveError) {
        return {
          status: statusForCode(err.code),
          body: { ok: false, code: err.code, message: err.message },
        };
      }
      return {
        status: 500,
        body: { ok: false, code: 'INTERNAL', message: 'internal error' },
      };
    }
  }
}

function statusForCode(code: ApproveErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return 400;
    case 'FUND_PLAN_NOT_FOUND':
      return 404;
    case 'INVALID_STATUS':
    case 'ALREADY_APPROVED':
    case 'CONFLICT':
      return 409;
    default:
      return 500;
  }
}

export const createDefaultHandler = (): FundPlanApproveHandler => {
  const repo = new InMemoryFundPlanRepo();
  const clock: Clock = { now: () => new Date() };
  const service = new FundPlanApproveService(repo, clock);
  return new FundPlanApproveHandler(service);
};

export const newIdempotencyKey = (): string => randomUUID();
