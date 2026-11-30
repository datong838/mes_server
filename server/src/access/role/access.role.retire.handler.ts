import { randomUUID } from 'node:crypto';

export const RoleRetireErrorCode = {
  INVALID_REQUEST: 'INVALID_REQUEST',
  ROLE_NOT_FOUND: 'ROLE_NOT_FOUND',
  ROLE_HAS_MEMBERS: 'ROLE_HAS_MEMBERS',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type RoleRetireErrorCode =
  (typeof RoleRetireErrorCode)[keyof typeof RoleRetireErrorCode];

export class RoleRetireError extends Error {
  readonly code: RoleRetireErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: RoleRetireErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RoleRetireError';
    this.code = code;
    this.details = details;
  }
}

export interface RoleRecord {
  readonly roleId: string;
  readonly tenantId: string;
  readonly name: string;
  readonly memberCount: number;
  readonly retiredAt: string | null;
  readonly retiredBy: string | null;
  readonly version: number;
}

export interface RetireReceipt {
  readonly receiptId: string;
  readonly idempotencyKey: string;
  readonly resultKind: 'RETIRED' | 'ALREADY_RETIRED';
  readonly roleId: string;
  readonly retiredAt: string;
  readonly version: number;
}

export interface RoleRetireRequest {
  readonly roleId: string;
  readonly tenantId: string;
  readonly operatorId: string;
  readonly idempotencyKey: string;
  readonly reason?: string;
  readonly force?: boolean;
}

export interface RoleRetireResponse {
  readonly ok: true;
  readonly receiptId: string;
  readonly idempotencyKey: string;
  readonly resultKind: 'RETIRED' | 'ALREADY_RETIRED';
  readonly roleId: string;
  readonly retiredAt: string;
  readonly version: number;
}

export interface RoleRetireFailure {
  readonly ok: false;
  readonly code: RoleRetireErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type RoleRetireResult = RoleRetireResponse | RoleRetireFailure;

export interface RoleRepo {
  findById(tenantId: string, roleId: string): Promise<RoleRecord | null>;
  markRetired(
    tenantId: string,
    roleId: string,
    retiredBy: string,
    retiredAt: string,
    expectedVersion: number,
  ): Promise<RoleRecord>;
  findReceiptByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<RetireReceipt | null>;
  saveReceipt(tenantId: string, receipt: RetireReceipt): Promise<void>;
}

export class InMemoryRoleRepo implements RoleRepo {
  private readonly roles = new Map<string, RoleRecord>();
  private readonly receipts = new Map<string, RetireReceipt>();

  private roleKey(tenantId: string, roleId: string): string {
    return `${tenantId}::${roleId}`;
  }

  private receiptKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  seed(record: RoleRecord): void {
    this.roles.set(this.roleKey(record.tenantId, record.roleId), record);
  }

  async findById(tenantId: string, roleId: string): Promise<RoleRecord | null> {
    const found = this.roles.get(this.roleKey(tenantId, roleId));
    return found ?? null;
  }

  async markRetired(
    tenantId: string,
    roleId: string,
    retiredBy: string,
    retiredAt: string,
    expectedVersion: number,
  ): Promise<RoleRecord> {
    const key = this.roleKey(tenantId, roleId);
    const current = this.roles.get(key);
    if (current == null) {
      throw new RoleRetireError(
        RoleRetireErrorCode.ROLE_NOT_FOUND,
        `role not found: ${roleId}`,
        { tenantId, roleId },
      );
    }
    if (current.version !== expectedVersion) {
      throw new RoleRetireError(
        RoleRetireErrorCode.VERSION_CONFLICT,
        `version conflict for role ${roleId}`,
        { expectedVersion, actualVersion: current.version },
      );
    }
    const updated: RoleRecord = {
      roleId: current.roleId,
      tenantId: current.tenantId,
      name: current.name,
      memberCount: current.memberCount,
      retiredAt,
      retiredBy,
      version: current.version + 1,
    };
    this.roles.set(key, updated);
    return updated;
  }

  async findReceiptByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<RetireReceipt | null> {
    const found = this.receipts.get(this.receiptKey(tenantId, idempotencyKey));
    return found ?? null;
  }

  async saveReceipt(tenantId: string, receipt: RetireReceipt): Promise<void> {
    this.receipts.set(
      this.receiptKey(tenantId, receipt.idempotencyKey),
      receipt,
    );
  }
}

export interface RoleRetireServiceDeps {
  readonly repo: RoleRepo;
  readonly now: () => Date;
  readonly newReceiptId: () => string;
}

export class RoleRetireService {
  private readonly repo: RoleRepo;
  private readonly now: () => Date;
  private readonly newReceiptId: () => string;

  constructor(deps: RoleRetireServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now;
    this.newReceiptId = deps.newReceiptId;
  }

  async retire(request: RoleRetireRequest): Promise<RoleRetireResult> {
    const existingReceipt = await this.repo.findReceiptByIdempotencyKey(
      request.tenantId,
      request.idempotencyKey,
    );
    if (existingReceipt != null) {
      if (existingReceipt.roleId !== request.roleId) {
        return {
          ok: false,
          code: RoleRetireErrorCode.IDEMPOTENCY_CONFLICT,
          message: 'idempotency key already used for a different role',
          details: {
            idempotencyKey: request.idempotencyKey,
            existingRoleId: existingReceipt.roleId,
            requestedRoleId: request.roleId,
          },
        };
      }
      return {
        ok: true,
        receiptId: existingReceipt.receiptId,
        idempotencyKey: existingReceipt.idempotencyKey,
        resultKind: existingReceipt.resultKind,
        roleId: existingReceipt.roleId,
        retiredAt: existingReceipt.retiredAt,
        version: existingReceipt.version,
      };
    }

    const role = await this.repo.findById(request.tenantId, request.roleId);
    if (role == null) {
      return {
        ok: false,
        code: RoleRetireErrorCode.ROLE_NOT_FOUND,
        message: `role not found: ${request.roleId}`,
        details: { tenantId: request.tenantId, roleId: request.roleId },
      };
    }

    if (role.retiredAt != null) {
      const receipt: RetireReceipt = {
        receiptId: this.newReceiptId(),
        idempotencyKey: request.idempotencyKey,
        resultKind: 'ALREADY_RETIRED',
        roleId: role.roleId,
        retiredAt: role.retiredAt,
        version: role.version,
      };
      await this.repo.saveReceipt(request.tenantId, receipt);
      return {
        ok: true,
        receiptId: receipt.receiptId,
        idempotencyKey: receipt.idempotencyKey,
        resultKind: receipt.resultKind,
        roleId: receipt.roleId,
        retiredAt: receipt.retiredAt,
        version: receipt.version,
      };
    }

    if (role.memberCount > 0 && request.force !== true) {
      return {
        ok: false,
        code: RoleRetireErrorCode.ROLE_HAS_MEMBERS,
        message: `role ${request.roleId} still has ${role.memberCount} members`,
        details: { roleId: request.roleId, memberCount: role.memberCount },
      };
    }

    const retiredAt = this.now().toISOString();
    let updated: RoleRecord;
    try {
      updated = await this.repo.markRetired(
        request.tenantId,
        request.roleId,
        request.operatorId,
        retiredAt,
        role.version,
      );
    } catch (err) {
      if (err instanceof RoleRetireError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
          details: err.details,
        };
      }
      return {
        ok: false,
        code: RoleRetireErrorCode.INTERNAL_ERROR,
        message: err instanceof Error ? err.message : 'unknown error',
      };
    }

    const receipt: RetireReceipt = {
      receiptId: this.newReceiptId(),
      idempotencyKey: request.idempotencyKey,
      resultKind: 'RETIRED',
      roleId: updated.roleId,
      retiredAt: updated.retiredAt ?? retiredAt,
      version: updated.version,
    };
    await this.repo.saveReceipt(request.tenantId, receipt);

    return {
      ok: true,
      receiptId: receipt.receiptId,
      idempotencyKey: receipt.idempotencyKey,
      resultKind: receipt.resultKind,
      roleId: receipt.roleId,
      retiredAt: receipt.retiredAt,
      version: receipt.version,
    };
  }
}

export interface RoleRetireHandlerDeps {
  readonly service: RoleRetireService;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(
  input: unknown,
): RoleRetireRequest | RoleRetireFailure {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      code: RoleRetireErrorCode.INVALID_REQUEST,
      message: 'request body must be an object',
    };
  }
  const raw = input as Record<string, unknown>;
  const roleId = raw['roleId'];
  const tenantId = raw['tenantId'];
  const operatorId = raw['operatorId'];
  const idempotencyKey = raw['idempotencyKey'];
  const reason = raw['reason'];
  const force = raw['force'];

  if (!isNonEmptyString(roleId)) {
    return {
      ok: false,
      code: RoleRetireErrorCode.INVALID_REQUEST,
      message: 'roleId is required and must be a non-empty string',
    };
  }
  if (!isNonEmptyString(tenantId)) {
    return {
      ok: false,
      code: RoleRetireErrorCode.INVALID_REQUEST,
      message: 'tenantId is required and must be a non-empty string',
    };
  }
  if (!isNonEmptyString(operatorId)) {
    return {
      ok: false,
      code: RoleRetireErrorCode.INVALID_REQUEST,
      message: 'operatorId is required and must be a non-empty string',
    };
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return {
      ok: false,
      code: RoleRetireErrorCode.INVALID_REQUEST,
      message: 'idempotencyKey is required and must be a non-empty string',
    };
  }
  if (reason !== undefined && typeof reason !== 'string') {
    return {
      ok: false,
      code: RoleRetireErrorCode.INVALID_REQUEST,
      message: 'reason must be a string when provided',
    };
  }
  if (force !== undefined && typeof force !== 'boolean') {
    return {
      ok: false,
      code: RoleRetireErrorCode.INVALID_REQUEST,
      message: 'force must be a boolean when provided',
    };
  }

  const request: RoleRetireRequest = {
    roleId,
    tenantId,
    operatorId,
    idempotencyKey,
    ...(reason !== undefined ? { reason } : {}),
    ...(force !== undefined ? { force } : {}),
  };
  return request;
}

function isFailure(value: RoleRetireRequest | RoleRetireFailure): value is RoleRetireFailure {
  return (value as { ok?: unknown }).ok === false;
}

export function createRoleRetireHandler(deps: RoleRetireHandlerDeps) {
  return async function roleRetireHandler(
    input: unknown,
  ): Promise<RoleRetireResult> {
    const validated = validateRequest(input);
    if (isFailure(validated)) {
      return validated;
    }
    try {
      return await deps.service.retire(validated);
    } catch (err) {
      if (err instanceof RoleRetireError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
          details: err.details,
        };
      }
      return {
        ok: false,
        code: RoleRetireErrorCode.INTERNAL_ERROR,
        message: err instanceof Error ? err.message : 'unknown error',
      };
    }
  };
}

export function defaultReceiptId(
  tenantId: string,
  roleId: string,
  idempotencyKey: string,
): string {
  return `rcpt_${tenantId}_${roleId}_${idempotencyKey}`;
}

export function createDefaultRoleRetireHandler(
  repo: RoleRepo = new InMemoryRoleRepo(),
) {
  const service = new RoleRetireService({
    repo,
    now: () => new Date(),
    newReceiptId: () => randomUUID(),
  });
  return createRoleRetireHandler({ service });
}

export const handler = createDefaultRoleRetireHandler();
