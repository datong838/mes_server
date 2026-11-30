import { randomUUID } from 'node:crypto';

export interface SuspendRoleRequest {
  roleId: string;
  reason?: string;
  operatorId?: string;
  idempotencyKey?: string;
}

export interface SuspendRoleResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'role.suspended';
  roleId: string;
  status: 'suspended';
  suspendedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ROLE_NOT_FOUND'
  | 'ROLE_ALREADY_SUSPENDED'
  | 'ROLE_NOT_SUSPENDABLE'
  | 'INTERNAL_ERROR';

export interface ErrorResponse {
  ok: false;
  code: ErrorCode;
  message: string;
}

export type HandlerResult<T> = { ok: true; data: T } | ErrorResponse;

export interface RoleRecord {
  roleId: string;
  status: 'draft' | 'active' | 'suspended';
  suspendedAt?: string;
}

export interface RoleRepo {
  findById(roleId: string): Promise<RoleRecord | undefined>;
  save(record: RoleRecord): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<SuspendRoleResponse | undefined>;
  save(key: string, response: SuspendRoleResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  roleRepo: RoleRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

function isMoldError<T>(v: T | ErrorResponse): v is ErrorResponse {
  return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
}

function fail(code: ErrorCode, message: string): ErrorResponse {
  return { ok: false, code, message };
}

function validateRequest(
  req: SuspendRoleRequest | null | undefined,
): SuspendRoleRequest | ErrorResponse {
  if (req == null || typeof req !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body is required');
  }
  const roleId = req.roleId;
  if (typeof roleId !== 'string' || roleId.trim().length === 0) {
    return fail('INVALID_ARGUMENT', 'roleId is required');
  }
  if (req.reason !== undefined && typeof req.reason !== 'string') {
    return fail('INVALID_ARGUMENT', 'reason must be a string');
  }
  if (req.operatorId !== undefined && typeof req.operatorId !== 'string') {
    return fail('INVALID_ARGUMENT', 'operatorId must be a string');
  }
  if (req.idempotencyKey !== undefined && typeof req.idempotencyKey !== 'string') {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a string');
  }
  return {
    roleId: roleId.trim(),
    reason: req.reason,
    operatorId: req.operatorId,
    idempotencyKey: req.idempotencyKey,
  };
}

export function createSuspendRoleHandler(
  deps: HandlerDeps,
): (req: SuspendRoleRequest) => Promise<HandlerResult<SuspendRoleResponse>> {
  return async function suspendRole(
    req: SuspendRoleRequest,
  ): Promise<HandlerResult<SuspendRoleResponse>> {
    const validated = validateRequest(req);
    if (isMoldError(validated)) {
      return validated;
    }

    const idempotencyKey =
      validated.idempotencyKey !== undefined && validated.idempotencyKey.trim().length > 0
        ? validated.idempotencyKey.trim()
        : `role.suspend:${validated.roleId}`;

    try {
      const existing = await deps.receiptRepo.findByIdempotencyKey(idempotencyKey);
      if (existing !== undefined) {
        return { ok: true, data: existing };
      }

      const record = await deps.roleRepo.findById(validated.roleId);
      if (record === undefined) {
        return fail('ROLE_NOT_FOUND', `role ${validated.roleId} not found`);
      }
      if (record.status === 'suspended') {
        return fail('ROLE_ALREADY_SUSPENDED', `role ${validated.roleId} already suspended`);
      }
      if (record.status !== 'active') {
        return fail(
          'ROLE_NOT_SUSPENDABLE',
          `role ${validated.roleId} in status ${record.status} cannot be suspended`,
        );
      }

      const suspendedAt = deps.clock.now().toISOString();
      const updated: RoleRecord = {
        roleId: record.roleId,
        status: 'suspended',
        suspendedAt,
      };
      await deps.roleRepo.save(updated);

      const response: SuspendRoleResponse = {
        receiptId: deps.idGenerator.next(),
        idempotencyKey,
        resultKind: 'role.suspended',
        roleId: updated.roleId,
        status: 'suspended',
        suspendedAt,
      };
      await deps.receiptRepo.save(idempotencyKey, response);
      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export function createInMemoryDeps(): HandlerDeps {
  const roles = new Map<string, RoleRecord>();
  const receipts = new Map<string, SuspendRoleResponse>();
  let counter = 0;

  const roleRepo: RoleRepo = {
    async findById(roleId: string): Promise<RoleRecord | undefined> {
      return roles.get(roleId);
    },
    async save(record: RoleRecord): Promise<void> {
      roles.set(record.roleId, { ...record });
    },
  };

  const receiptRepo: ReceiptRepo = {
    async findByIdempotencyKey(key: string): Promise<SuspendRoleResponse | undefined> {
      return receipts.get(key);
    },
    async save(key: string, response: SuspendRoleResponse): Promise<void> {
      receipts.set(key, { ...response });
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date();
    },
  };

  const idGenerator: IdGenerator = {
    next(): string {
      counter += 1;
      return `rcpt_${counter}_${randomUUID()}`;
    },
  };

  return { roleRepo, receiptRepo, clock, idGenerator };
}

export const handler = createSuspendRoleHandler(createInMemoryDeps());
