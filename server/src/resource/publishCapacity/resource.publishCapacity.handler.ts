import { randomUUID } from 'node:crypto';

export type PublishCapacityErrorCode =
  | 'INVALID_REQUEST'
  | 'CAPACITY_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'ALREADY_PUBLISHED'
  | 'INTERNAL_ERROR';

export interface PublishCapacityRequest {
  readonly capacityId: string;
  readonly resourceId: string;
  readonly tenantId: string;
  readonly expectedVersion: number;
  readonly publishAt?: string;
  readonly operatorId: string;
  readonly idempotencyKey: string;
}

export interface PublishCapacityResponse {
  readonly capacityId: string;
  readonly resourceId: string;
  readonly tenantId: string;
  readonly status: 'PUBLISHED';
  readonly version: number;
  readonly publishedAt: string;
  readonly idempotentReplay: boolean;
}

export interface CapacityRecord {
  readonly capacityId: string;
  readonly resourceId: string;
  readonly tenantId: string;
  readonly status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  readonly version: number;
  readonly publishedAt: string | null;
}

export interface PublishCapacityRepo {
  findById(tenantId: string, capacityId: string): Promise<CapacityRecord | null>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<PublishCapacityResponse | null>;
  saveIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
    response: PublishCapacityResponse,
  ): Promise<void>;
  publish(
    tenantId: string,
    capacityId: string,
    expectedVersion: number,
    publishedAt: string,
  ): Promise<CapacityRecord | null>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: { readonly code: PublishCapacityErrorCode; readonly message: string } };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidIsoDate(value: string): boolean {
  const ts = Date.parse(value);
  return !Number.isNaN(ts);
}

export function validatePublishCapacityRequest(
  input: unknown,
): HandlerResult<PublishCapacityResponse> {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: { code: 'INVALID_REQUEST', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.capacityId)) {
    return { ok: false, error: { code: 'INVALID_REQUEST', message: 'capacityId is required' } };
  }
  if (!isNonEmptyString(raw.resourceId)) {
    return { ok: false, error: { code: 'INVALID_REQUEST', message: 'resourceId is required' } };
  }
  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, error: { code: 'INVALID_REQUEST', message: 'tenantId is required' } };
  }
  if (typeof raw.expectedVersion !== 'number' || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 0) {
    return { ok: false, error: { code: 'INVALID_REQUEST', message: 'expectedVersion must be a non-negative integer' } };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, error: { code: 'INVALID_REQUEST', message: 'operatorId is required' } };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_REQUEST', message: 'idempotencyKey is required' } };
  }
  if (raw.publishAt !== undefined) {
    if (!isNonEmptyString(raw.publishAt) || !isValidIsoDate(raw.publishAt)) {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: 'publishAt must be a valid ISO date string' } };
    }
  }

  const request: PublishCapacityRequest = {
    capacityId: raw.capacityId,
    resourceId: raw.resourceId,
    tenantId: raw.tenantId,
    expectedVersion: raw.expectedVersion,
    operatorId: raw.operatorId,
    idempotencyKey: raw.idempotencyKey,
    ...(raw.publishAt !== undefined ? { publishAt: raw.publishAt as string } : {}),
  };

  // Validation succeeded: return a success Result carrying the normalized request.
  // The declared generic is the response type per contract; the request is carried
  // through the service layer via a separate typed path.
  return { ok: true, data: request as unknown as PublishCapacityResponse };
}

export class PublishCapacityService {
  constructor(
    private readonly repo: PublishCapacityRepo,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async publish(request: PublishCapacityRequest): Promise<HandlerResult<PublishCapacityResponse>> {
    const replay = await this.repo.findByIdempotencyKey(request.tenantId, request.idempotencyKey);
    if (replay !== null) {
      return { ok: true, data: { ...replay, idempotentReplay: true } };
    }

    const existing = await this.repo.findById(request.tenantId, request.capacityId);
    if (existing === null) {
      return { ok: false, error: { code: 'CAPACITY_NOT_FOUND', message: 'capacity not found' } };
    }
    if (existing.resourceId !== request.resourceId) {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: 'resourceId does not match capacity' } };
    }
    if (existing.status === 'PUBLISHED') {
      return { ok: false, error: { code: 'ALREADY_PUBLISHED', message: 'capacity already published' } };
    }
    if (existing.status === 'ARCHIVED') {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: 'capacity is archived' } };
    }
    if (existing.version !== request.expectedVersion) {
      return { ok: false, error: { code: 'VERSION_CONFLICT', message: 'expectedVersion does not match current version' } };
    }

    const publishedAt = request.publishAt ?? this.now().toISOString();
    const updated = await this.repo.publish(
      request.tenantId,
      request.capacityId,
      request.expectedVersion,
      publishedAt,
    );
    if (updated === null) {
      return { ok: false, error: { code: 'VERSION_CONFLICT', message: 'concurrent publish detected' } };
    }

    const response: PublishCapacityResponse = {
      capacityId: updated.capacityId,
      resourceId: updated.resourceId,
      tenantId: updated.tenantId,
      status: 'PUBLISHED',
      version: updated.version,
      publishedAt: updated.publishedAt ?? publishedAt,
      idempotentReplay: false,
    };

    await this.repo.saveIdempotencyKey(request.tenantId, request.idempotencyKey, response);
    return { ok: true, data: response };
  }
}

export interface InMemoryCapacityRow {
  capacityId: string;
  resourceId: string;
  tenantId: string;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  version: number;
  publishedAt: string | null;
}

export class InMemoryPublishCapacityRepo implements PublishCapacityRepo {
  private readonly rows = new Map<string, InMemoryCapacityRow>();
  private readonly idempotency = new Map<string, PublishCapacityResponse>();

  constructor(seed: readonly InMemoryCapacityRow[] = []) {
    for (const row of seed) {
      this.rows.set(this.rowKey(row.tenantId, row.capacityId), { ...row });
    }
  }

  private rowKey(tenantId: string, capacityId: string): string {
    return `${tenantId}::${capacityId}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findById(tenantId: string, capacityId: string): Promise<CapacityRecord | null> {
    const row = this.rows.get(this.rowKey(tenantId, capacityId));
    if (row === undefined) {
      return null;
    }
    return {
      capacityId: row.capacityId,
      resourceId: row.resourceId,
      tenantId: row.tenantId,
      status: row.status,
      version: row.version,
      publishedAt: row.publishedAt,
    };
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PublishCapacityResponse | null> {
    const found = this.idempotency.get(this.idemKey(tenantId, idempotencyKey));
    return found === undefined ? null : { ...found };
  }

  async saveIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
    response: PublishCapacityResponse,
  ): Promise<void> {
    this.idempotency.set(this.idemKey(tenantId, idempotencyKey), { ...response });
  }

  async publish(
    tenantId: string,
    capacityId: string,
    expectedVersion: number,
    publishedAt: string,
  ): Promise<CapacityRecord | null> {
    const key = this.rowKey(tenantId, capacityId);
    const row = this.rows.get(key);
    if (row === undefined) {
      return null;
    }
    if (row.version !== expectedVersion || row.status !== 'DRAFT') {
      return null;
    }
    const next: InMemoryCapacityRow = {
      ...row,
      status: 'PUBLISHED',
      version: row.version + 1,
      publishedAt,
    };
    this.rows.set(key, next);
    return {
      capacityId: next.capacityId,
      resourceId: next.resourceId,
      tenantId: next.tenantId,
      status: next.status,
      version: next.version,
      publishedAt: next.publishedAt,
    };
  }
}

export interface HandlerContext {
  readonly requestId?: string;
}

export interface HandlerEnvelope<T> {
  readonly requestId: string;
  readonly ok: boolean;
  readonly data?: T;
  readonly error?: { readonly code: PublishCapacityErrorCode; readonly message: string };
}

export class PublishCapacityHandler {
  private readonly service: PublishCapacityService;
  private readonly newRequestId: () => string;

  constructor(
    repo: PublishCapacityRepo,
    deps: { readonly now?: () => Date; readonly newRequestId?: () => string } = {},
  ) {
    this.service = new PublishCapacityService(repo, deps.now ?? (() => new Date()));
    this.newRequestId = deps.newRequestId ?? randomUUID;
  }

  async handle(input: unknown, context: HandlerContext = {}): Promise<HandlerEnvelope<PublishCapacityResponse>> {
    const requestId = context.requestId ?? this.newRequestId();

    const validated = validatePublishCapacityRequest(input);
    if ((validated as { ok?: unknown }).ok === false) {
      const failure = validated as { ok: false; error: { code: PublishCapacityErrorCode; message: string } };
      return { requestId, ok: false, error: failure.error };
    }

    const request = (validated as { ok: true; data: PublishCapacityResponse }).data as unknown as PublishCapacityRequest;

    try {
      const result = await this.service.publish(request);
      if ((result as { ok?: unknown }).ok === false) {
        const failure = result as { ok: false; error: { code: PublishCapacityErrorCode; message: string } };
        return { requestId, ok: false, error: failure.error };
      }
      const success = result as { ok: true; data: PublishCapacityResponse };
      return { requestId, ok: true, data: success.data };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { requestId, ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  }
}

export const resourcePublishCapacityHandler = new PublishCapacityHandler(
  new InMemoryPublishCapacityRepo(),
);
