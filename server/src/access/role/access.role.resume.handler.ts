import { randomUUID } from 'node:crypto';

export type RoleStatus = 'draft' | 'active' | 'suspended' | 'archived';

export interface RoleRecord {
  roleId: string;
  tenantId: string;
  name: string;
  status: RoleStatus;
  updatedAt: string;
}

export interface ResumeRoleRequest {
  roleId: string;
  tenantId: string;
  operatorId: string;
  idempotencyKey?: string;
  reason?: string;
}

export interface ResumeRoleResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'resumed' | 'already_active' | 'replayed';
  role: RoleRecord;
}

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'ROLE_NOT_FOUND'
  | 'ROLE_ARCHIVED'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ResumeRoleResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface RoleRepo {
  findById(tenantId: string, roleId: string): Promise<RoleRecord | undefined>;
  save(role: RoleRecord): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ResumeRoleResponse | undefined>;
  saveReceipt(
    tenantId: string,
    idempotencyKey: string,
    response: ResumeRoleResponse,
  ): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface ResumeRoleDeps {
  roleRepo: RoleRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  idGen: IdGenerator;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function validateRequest(req: ResumeRoleRequest): HandlerError | undefined {
  if (req == null || typeof req !== 'object') {
    return fail('INVALID_REQUEST', 'request body is required');
  }
  if (!isNonEmptyString(req.roleId)) {
    return fail('INVALID_REQUEST', 'roleId is required');
  }
  if (!isNonEmptyString(req.tenantId)) {
    return fail('INVALID_REQUEST', 'tenantId is required');
  }
  if (!isNonEmptyString(req.operatorId)) {
    return fail('INVALID_REQUEST', 'operatorId is required');
  }
  if (req.idempotencyKey !== undefined && !isNonEmptyString(req.idempotencyKey)) {
    return fail('INVALID_REQUEST', 'idempotencyKey must be a non-empty string when provided');
  }
  if (req.reason !== undefined && typeof req.reason !== 'string') {
    return fail('INVALID_REQUEST', 'reason must be a string when provided');
  }
  return undefined;
}

export function createResumeRoleHandler(
  deps: ResumeRoleDeps,
): (req: ResumeRoleRequest) => Promise<HandlerResult> {
  return async function resumeRoleHandler(req: ResumeRoleRequest): Promise<HandlerResult> {
    const invalid = validateRequest(req);
    if (invalid !== undefined) {
      return invalid;
    }

    const idempotencyKey =
      req.idempotencyKey !== undefined && req.idempotencyKey.trim().length > 0
        ? req.idempotencyKey
        : deps.idGen.next();

    try {
      const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(
        req.tenantId,
        idempotencyKey,
      );
      if (existingReceipt !== undefined) {
        return {
          ok: true,
          data: {
            ...existingReceipt,
            resultKind: 'replayed',
          },
        };
      }

      const role = await deps.roleRepo.findById(req.tenantId, req.roleId);
      if (role === undefined) {
        return fail('ROLE_NOT_FOUND', `role ${req.roleId} not found in tenant ${req.tenantId}`);
      }
      if (role.status === 'archived') {
        return fail('ROLE_ARCHIVED', `role ${req.roleId} is archived and cannot be resumed`);
      }

      const alreadyActive = role.status === 'active';
      const updatedRole: RoleRecord = alreadyActive
        ? role
        : {
            ...role,
            status: 'active',
            updatedAt: deps.clock.now().toISOString(),
          };

      if (!alreadyActive) {
        await deps.roleRepo.save(updatedRole);
      }

      const response: ResumeRoleResponse = {
        receiptId: deps.idGen.next(),
        idempotencyKey,
        resultKind: alreadyActive ? 'already_active' : 'resumed',
        role: updatedRole,
      };

      await deps.receiptRepo.saveReceipt(req.tenantId, idempotencyKey, response);

      return { ok: true, data: response };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export function createInMemoryDeps(seedRoles: RoleRecord[] = []): ResumeRoleDeps {
  const roles = new Map<string, RoleRecord>();
  for (const role of seedRoles) {
    roles.set(`${role.tenantId}::${role.roleId}`, { ...role });
  }

  const receipts = new Map<string, ResumeRoleResponse>();

  const roleRepo: RoleRepo = {
    async findById(tenantId: string, roleId: string): Promise<RoleRecord | undefined> {
      const found = roles.get(`${tenantId}::${roleId}`);
      return found === undefined ? undefined : { ...found };
    },
    async save(role: RoleRecord): Promise<void> {
      roles.set(`${role.tenantId}::${role.roleId}`, { ...role });
    },
  };

  const receiptRepo: ReceiptRepo = {
    async findByIdempotencyKey(
      tenantId: string,
      idempotencyKey: string,
    ): Promise<ResumeRoleResponse | undefined> {
      const found = receipts.get(`${tenantId}::${idempotencyKey}`);
      return found === undefined ? undefined : { ...found, role: { ...found.role } };
    },
    async saveReceipt(
      tenantId: string,
      idempotencyKey: string,
      response: ResumeRoleResponse,
    ): Promise<void> {
      receipts.set(`${tenantId}::${idempotencyKey}`, {
        ...response,
        role: { ...response.role },
      });
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date('2024-01-01T00:00:00.000Z');
    },
  };

  let counter = 0;
  const idGen: IdGenerator = {
    next(): string {
      counter += 1;
      return `id-${counter}-${randomUUID()}`;
    },
  };

  return { roleRepo, receiptRepo, clock, idGen };
}
