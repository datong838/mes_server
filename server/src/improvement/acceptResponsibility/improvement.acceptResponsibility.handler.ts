import { randomUUID } from 'node:crypto';

export type ImprovementStatus = 'OPEN' | 'ACCEPTED' | 'IN_PROGRESS' | 'CLOSED';

export interface ImprovementRecord {
  id: string;
  tenantId: string;
  status: ImprovementStatus;
  ownerId: string | null;
  acceptedAt: string | null;
  version: number;
}

export interface AcceptResponsibilityRequest {
  tenantId: string;
  improvementId: string;
  ownerId: string;
  idempotencyKey: string;
  expectedVersion?: number;
}

export interface AcceptResponsibilityResponse {
  improvementId: string;
  status: ImprovementStatus;
  ownerId: string;
  acceptedAt: string;
  version: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface ImprovementRepo {
  findById(tenantId: string, improvementId: string): Promise<ImprovementRecord | null>;
  save(record: ImprovementRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(tenantId: string, key: string): Promise<AcceptResponsibilityResponse | null>;
  put(tenantId: string, key: string, value: AcceptResponsibilityResponse): Promise<void>;
}

export class InMemoryImprovementRepo implements ImprovementRepo {
  private readonly rows = new Map<string, ImprovementRecord>();

  constructor(seed: ImprovementRecord[] = []) {
    for (const row of seed) {
      this.rows.set(this.key(row.tenantId, row.id), { ...row });
    }
  }

  private key(tenantId: string, improvementId: string): string {
    return `${tenantId}::${improvementId}`;
  }

  async findById(tenantId: string, improvementId: string): Promise<ImprovementRecord | null> {
    const row = this.rows.get(this.key(tenantId, improvementId));
    return row ? { ...row } : null;
  }

  async save(record: ImprovementRecord): Promise<void> {
    this.rows.set(this.key(record.tenantId, record.id), { ...record });
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, AcceptResponsibilityResponse>();

  private key(tenantId: string, key: string): string {
    return `${tenantId}::${key}`;
  }

  async get(tenantId: string, key: string): Promise<AcceptResponsibilityResponse | null> {
    const value = this.entries.get(this.key(tenantId, key));
    return value ? { ...value } : null;
  }

  async put(tenantId: string, key: string, value: AcceptResponsibilityResponse): Promise<void> {
    this.entries.set(this.key(tenantId, key), { ...value });
  }
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<AcceptResponsibilityRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId) || !ID_PATTERN.test(raw.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is invalid', details: { field: 'tenantId' } } };
  }
  if (!isNonEmptyString(raw.improvementId) || !ID_PATTERN.test(raw.improvementId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'improvementId is invalid', details: { field: 'improvementId' } } };
  }
  if (!isNonEmptyString(raw.ownerId) || !ID_PATTERN.test(raw.ownerId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'ownerId is invalid', details: { field: 'ownerId' } } };
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_PATTERN.test(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid', details: { field: 'idempotencyKey' } } };
  }
  if (raw.expectedVersion !== undefined) {
    if (typeof raw.expectedVersion !== 'number' || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 0) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion is invalid', details: { field: 'expectedVersion' } } };
    }
  }

  return {
    ok: true,
    value: {
      tenantId: raw.tenantId,
      improvementId: raw.improvementId,
      ownerId: raw.ownerId,
      idempotencyKey: raw.idempotencyKey,
      ...(raw.expectedVersion !== undefined ? { expectedVersion: raw.expectedVersion as number } : {}),
    },
  };
}

export interface AcceptResponsibilityDeps {
  repo: ImprovementRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
}

export class AcceptResponsibilityService {
  private readonly repo: ImprovementRepo;
  private readonly idempotency: IdempotencyStore;
  private readonly now: () => Date;

  constructor(deps: AcceptResponsibilityDeps) {
    this.repo = deps.repo;
    this.idempotency = deps.idempotency;
    this.now = deps.now ?? (() => new Date());
  }

  async execute(req: AcceptResponsibilityRequest): Promise<HandlerResult<AcceptResponsibilityResponse>> {
    const replay = await this.idempotency.get(req.tenantId, req.idempotencyKey);
    if (replay) {
      if (replay.improvementId !== req.improvementId || replay.ownerId !== req.ownerId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used with different payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, value: { ...replay, idempotentReplay: true } };
    }

    const record = await this.repo.findById(req.tenantId, req.improvementId);
    if (!record) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'improvement not found', details: { improvementId: req.improvementId } },
      };
    }

    if (req.expectedVersion !== undefined && record.version !== req.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'improvement version mismatch',
          details: { expectedVersion: req.expectedVersion, actualVersion: record.version },
        },
      };
    }

    if (record.status !== 'OPEN') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT_STATE',
          message: `cannot accept responsibility in status ${record.status}`,
          details: { status: record.status },
        },
      };
    }

    const acceptedAt = this.now().toISOString();
    const updated: ImprovementRecord = {
      ...record,
      status: 'ACCEPTED',
      ownerId: req.ownerId,
      acceptedAt,
      version: record.version + 1,
    };
    await this.repo.save(updated);

    const response: AcceptResponsibilityResponse = {
      improvementId: updated.id,
      status: updated.status,
      ownerId: req.ownerId,
      acceptedAt,
      version: updated.version,
      idempotentReplay: false,
    };
    await this.idempotency.put(req.tenantId, req.idempotencyKey, response);
    return { ok: true, value: response };
  }
}

export interface HandlerContext {
  requestId?: string;
}

export interface HandlerOutput {
  status: number;
  body: Record<string, unknown>;
}

export class AcceptResponsibilityHandler {
  private readonly service: AcceptResponsibilityService;

  constructor(service: AcceptResponsibilityService) {
    this.service = service;
  }

  async handle(input: unknown, ctx: HandlerContext = {}): Promise<HandlerOutput> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return {
        status: 400,
        body: { error: validated.error, requestId: ctx.requestId ?? randomUUID() },
      };
    }

    const result = await this.service.execute(validated.value);
    if (!result.ok) {
      const statusByCode: Record<ErrorCode, number> = {
        INVALID_ARGUMENT: 400,
        NOT_FOUND: 404,
        CONFLICT_STATE: 409,
        VERSION_CONFLICT: 409,
        IDEMPOTENCY_CONFLICT: 409,
      };
      return {
        status: statusByCode[result.error.code],
        body: { error: result.error, requestId: ctx.requestId ?? randomUUID() },
      };
    }

    return {
      status: result.value.idempotentReplay ? 200 : 201,
      body: { data: result.value, requestId: ctx.requestId ?? randomUUID() },
    };
  }
}

export function createAcceptResponsibilityHandler(deps: AcceptResponsibilityDeps): AcceptResponsibilityHandler {
  return new AcceptResponsibilityHandler(new AcceptResponsibilityService(deps));
}
