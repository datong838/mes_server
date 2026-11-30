import { randomUUID } from 'node:crypto';

export type PrincipalStatus = 'active' | 'suspended' | 'revoked';

export interface PrincipalRecord {
  principalId: string;
  tenantId: string;
  status: PrincipalStatus;
  suspendedAt: string | null;
  suspendReason: string | null;
  version: number;
  updatedAt: string;
}

export interface SuspendPrincipalRequest {
  tenantId: string;
  principalId: string;
  reason: string;
  expectedVersion?: number;
  idempotencyKey?: string;
}

export interface SuspendPrincipalResponse {
  principalId: string;
  tenantId: string;
  status: PrincipalStatus;
  suspendedAt: string;
  suspendReason: string;
  version: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'ALREADY_SUSPENDED'
  | 'PRINCIPAL_REVOKED'
  | 'INTERNAL_ERROR';

export class AccessError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AccessError';
    this.code = code;
    this.details = details;
  }
}

export interface PrincipalRepo {
  findById(tenantId: string, principalId: string): Promise<PrincipalRecord | null>;
  save(record: PrincipalRecord): Promise<PrincipalRecord>;
  findIdempotency(tenantId: string, key: string): Promise<SuspendPrincipalResponse | null>;
  saveIdempotency(tenantId: string, key: string, response: SuspendPrincipalResponse): Promise<void>;
}

export class InMemoryPrincipalRepo implements PrincipalRepo {
  private readonly records = new Map<string, PrincipalRecord>();
  private readonly idempotency = new Map<string, SuspendPrincipalResponse>();

  private recordKey(tenantId: string, principalId: string): string {
    return `${tenantId}::${principalId}`;
  }

  private idemKey(tenantId: string, key: string): string {
    return `${tenantId}::${key}`;
  }

  seed(record: PrincipalRecord): void {
    this.records.set(this.recordKey(record.tenantId, record.principalId), { ...record });
  }

  async findById(tenantId: string, principalId: string): Promise<PrincipalRecord | null> {
    const found = this.records.get(this.recordKey(tenantId, principalId));
    return found ? { ...found } : null;
  }

  async save(record: PrincipalRecord): Promise<PrincipalRecord> {
    const stored: PrincipalRecord = { ...record };
    this.records.set(this.recordKey(record.tenantId, record.principalId), stored);
    return { ...stored };
  }

  async findIdempotency(tenantId: string, key: string): Promise<SuspendPrincipalResponse | null> {
    const found = this.idempotency.get(this.idemKey(tenantId, key));
    return found ? { ...found } : null;
  }

  async saveIdempotency(
    tenantId: string,
    key: string,
    response: SuspendPrincipalResponse,
  ): Promise<void> {
    this.idempotency.set(this.idemKey(tenantId, key), { ...response });
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateSuspendRequest(input: unknown): SuspendPrincipalRequest {
  if (input == null || typeof input !== 'object') {
    throw new AccessError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    throw new AccessError('INVALID_ARGUMENT', 'tenantId is required', { field: 'tenantId' });
  }
  if (!isNonEmptyString(raw.principalId)) {
    throw new AccessError('INVALID_ARGUMENT', 'principalId is required', { field: 'principalId' });
  }
  if (!isNonEmptyString(raw.reason)) {
    throw new AccessError('INVALID_ARGUMENT', 'reason is required', { field: 'reason' });
  }
  if (raw.reason.length > 512) {
    throw new AccessError('INVALID_ARGUMENT', 'reason must be at most 512 characters', {
      field: 'reason',
    });
  }

  let expectedVersion: number | undefined;
  if (raw.expectedVersion !== undefined && raw.expectedVersion !== null) {
    if (
      typeof raw.expectedVersion !== 'number' ||
      !Number.isInteger(raw.expectedVersion) ||
      raw.expectedVersion < 0
    ) {
      throw new AccessError('INVALID_ARGUMENT', 'expectedVersion must be a non-negative integer', {
        field: 'expectedVersion',
      });
    }
    expectedVersion = raw.expectedVersion;
  }

  let idempotencyKey: string | undefined;
  if (raw.idempotencyKey !== undefined && raw.idempotencyKey !== null) {
    if (!isNonEmptyString(raw.idempotencyKey)) {
      throw new AccessError('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string', {
        field: 'idempotencyKey',
      });
    }
    idempotencyKey = raw.idempotencyKey;
  }

  const validated: SuspendPrincipalRequest = {
    tenantId: raw.tenantId,
    principalId: raw.principalId,
    reason: raw.reason,
  };
  if (expectedVersion !== undefined) {
    validated.expectedVersion = expectedVersion;
  }
  if (idempotencyKey !== undefined) {
    validated.idempotencyKey = idempotencyKey;
  }
  return validated;
}

export interface SuspendPrincipalDeps {
  repo: PrincipalRepo;
  now?: () => Date;
  newId?: () => string;
}

export class SuspendPrincipalService {
  private readonly repo: PrincipalRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: SuspendPrincipalDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  async suspend(request: SuspendPrincipalRequest): Promise<SuspendPrincipalResponse> {
    const { tenantId, principalId, reason, expectedVersion, idempotencyKey } = request;

    if (idempotencyKey !== undefined) {
      const replay = await this.repo.findIdempotency(tenantId, idempotencyKey);
      if (replay !== null) {
        return { ...replay, idempotentReplay: true };
      }
    }

    const record = await this.repo.findById(tenantId, principalId);
    if (record === null) {
      throw new AccessError('NOT_FOUND', 'principal not found', { tenantId, principalId });
    }

    if (record.status === 'revoked') {
      throw new AccessError('PRINCIPAL_REVOKED', 'principal is revoked and cannot be suspended', {
        tenantId,
        principalId,
      });
    }

    if (expectedVersion !== undefined && record.version !== expectedVersion) {
      throw new AccessError('VERSION_CONFLICT', 'expectedVersion does not match current version', {
        expectedVersion,
        actualVersion: record.version,
      });
    }

    if (record.status === 'suspended') {
      throw new AccessError('ALREADY_SUSPENDED', 'principal is already suspended', {
        tenantId,
        principalId,
      });
    }

    const nowIso = this.now().toISOString();
    const updated: PrincipalRecord = {
      principalId: record.principalId,
      tenantId: record.tenantId,
      status: 'suspended',
      suspendedAt: nowIso,
      suspendReason: reason,
      version: record.version + 1,
      updatedAt: nowIso,
    };

    const saved = await this.repo.save(updated);

    const response: SuspendPrincipalResponse = {
      principalId: saved.principalId,
      tenantId: saved.tenantId,
      status: saved.status,
      suspendedAt: saved.suspendedAt ?? nowIso,
      suspendReason: saved.suspendReason ?? reason,
      version: saved.version,
      idempotentReplay: false,
    };

    if (idempotencyKey !== undefined) {
      await this.repo.saveIdempotency(tenantId, idempotencyKey, response);
    }

    return response;
  }
}

export interface HandlerResult {
  status: number;
  body:
    | SuspendPrincipalResponse
    | { code: ErrorCode; message: string; details: Record<string, unknown> };
}

export class SuspendPrincipalHandler {
  private readonly service: SuspendPrincipalService;

  constructor(service: SuspendPrincipalService) {
    this.service = service;
  }

  async handle(input: unknown): Promise<HandlerResult> {
    let request: SuspendPrincipalRequest;
    try {
      request = validateSuspendRequest(input);
    } catch (err) {
      if (err instanceof AccessError) {
        return {
          status: 400,
          body: { code: err.code, message: err.message, details: err.details },
        };
      }
      return {
        status: 500,
        body: {
          code: 'INTERNAL_ERROR',
          message: 'unexpected validation failure',
          details: {},
        },
      };
    }

    try {
      const response = await this.service.suspend(request);
      return { status: 200, body: response };
    } catch (err) {
      if (err instanceof AccessError) {
        const status = this.statusForCode(err.code);
        return {
          status,
          body: { code: err.code, message: err.message, details: err.details },
        };
      }
      return {
        status: 500,
        body: {
          code: 'INTERNAL_ERROR',
          message: 'unexpected error while suspending principal',
          details: {},
        },
      };
    }
  }

  private statusForCode(code: ErrorCode): number {
    switch (code) {
      case 'INVALID_ARGUMENT':
        return 400;
      case 'NOT_FOUND':
        return 404;
      case 'VERSION_CONFLICT':
        return 409;
      case 'ALREADY_SUSPENDED':
        return 409;
      case 'PRINCIPAL_REVOKED':
        return 409;
      case 'INTERNAL_ERROR':
        return 500;
      default:
        return 500;
    }
  }
}

export function createSuspendPrincipalHandler(
  repo: PrincipalRepo = new InMemoryPrincipalRepo(),
): SuspendPrincipalHandler {
  const service = new SuspendPrincipalService({ repo });
  return new SuspendPrincipalHandler(service);
}
