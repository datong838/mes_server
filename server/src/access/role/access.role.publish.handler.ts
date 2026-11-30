import { randomUUID } from 'node:crypto';

/**
 * T-access.role.publish
 * Publish a role (draft -> published). Idempotent by idempotencyKey.
 */

export type ResultKind = 'published' | 'already_published';

export interface PublishRoleRequest {
  roleId: string;
  idempotencyKey: string;
  publishedBy: string;
  note?: string;
}

export interface PublishRoleResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  roleId: string;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'ROLE_NOT_FOUND'
  | 'ROLE_ALREADY_PUBLISHED'
  | 'ROLE_NOT_PUBLISHABLE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface RoleRecord {
  roleId: string;
  name: string;
  status: 'draft' | 'published' | 'archived';
  version: number;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
}

export interface PublishReceipt {
  receiptId: string;
  idempotencyKey: string;
  roleId: string;
  resultKind: ResultKind;
  publishedAt: string;
}

export interface RoleRepo {
  findById(roleId: string): Promise<RoleRecord | null>;
  save(record: RoleRecord): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<PublishReceipt | null>;
  save(receipt: PublishReceipt): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface PublishDeps {
  roleRepo: RoleRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function fail<T>(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<T> {
  const error: HandlerError = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { ok: false, error };
}

export function validatePublishRequest(raw: unknown): HandlerResult<PublishRoleRequest> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail('INVALID_REQUEST', 'Request body must be a non-null object');
  }
  const obj = raw as Record<string, unknown>;

  if (!isNonEmptyString(obj.roleId)) {
    return fail('INVALID_REQUEST', 'roleId is required and must be a non-empty string', { field: 'roleId' });
  }
  if (!isNonEmptyString(obj.idempotencyKey)) {
    return fail('INVALID_REQUEST', 'idempotencyKey is required and must be a non-empty string', {
      field: 'idempotencyKey',
    });
  }
  if (!isNonEmptyString(obj.publishedBy)) {
    return fail('INVALID_REQUEST', 'publishedBy is required and must be a non-empty string', {
      field: 'publishedBy',
    });
  }
  if (obj.note !== undefined && typeof obj.note !== 'string') {
    return fail('INVALID_REQUEST', 'note must be a string when provided', { field: 'note' });
  }

  const req: PublishRoleRequest = {
    roleId: obj.roleId.trim(),
    idempotencyKey: obj.idempotencyKey.trim(),
    publishedBy: obj.publishedBy.trim(),
  };
  if (typeof obj.note === 'string') {
    req.note = obj.note;
  }
  return { ok: true, value: req };
}

export async function publishRole(
  req: PublishRoleRequest,
  deps: PublishDeps,
): Promise<HandlerResult<PublishRoleResponse>> {
  try {
    // Idempotency: replay existing receipt if present.
    const existing = await deps.receiptRepo.findByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      if (existing.roleId !== req.roleId) {
        return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey already used for a different role', {
          idempotencyKey: req.idempotencyKey,
          existingRoleId: existing.roleId,
          requestedRoleId: req.roleId,
        });
      }
      return {
        ok: true,
        value: {
          receiptId: existing.receiptId,
          idempotencyKey: existing.idempotencyKey,
          resultKind: 'already_published',
          roleId: existing.roleId,
          publishedAt: existing.publishedAt,
        },
      };
    }

    const role = await deps.roleRepo.findById(req.roleId);
    if (!role) {
      return fail('ROLE_NOT_FOUND', 'Role not found', { roleId: req.roleId });
    }

    if (role.status === 'published') {
      // Role already published but no receipt for this key: record a receipt for idempotency.
      const now = deps.clock.now().toISOString();
      const publishedAt = role.publishedAt ?? now;
      const receipt: PublishReceipt = {
        receiptId: deps.idGenerator.next(),
        idempotencyKey: req.idempotencyKey,
        roleId: role.roleId,
        resultKind: 'already_published',
        publishedAt,
      };
      await deps.receiptRepo.save(receipt);
      return {
        ok: true,
        value: {
          receiptId: receipt.receiptId,
          idempotencyKey: receipt.idempotencyKey,
          resultKind: 'already_published',
          roleId: receipt.roleId,
          publishedAt: receipt.publishedAt,
        },
      };
    }

    if (role.status !== 'draft') {
      return fail('ROLE_NOT_PUBLISHABLE', 'Only draft roles can be published', {
        roleId: role.roleId,
        status: role.status,
      });
    }

    const now = deps.clock.now().toISOString();
    const updated: RoleRecord = {
      ...role,
      status: 'published',
      version: role.version + 1,
      updatedAt: now,
      publishedAt: now,
    };
    await deps.roleRepo.save(updated);

    const receipt: PublishReceipt = {
      receiptId: deps.idGenerator.next(),
      idempotencyKey: req.idempotencyKey,
      roleId: updated.roleId,
      resultKind: 'published',
      publishedAt: now,
    };
    await deps.receiptRepo.save(receipt);

    return {
      ok: true,
      value: {
        receiptId: receipt.receiptId,
        idempotencyKey: receipt.idempotencyKey,
        resultKind: 'published',
        roleId: receipt.roleId,
        publishedAt: receipt.publishedAt,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected error while publishing role';
    return fail('INTERNAL_ERROR', message);
  }
}

export function createInMemoryDeps(seedRoles: RoleRecord[] = []): PublishDeps {
  const roles = new Map<string, RoleRecord>();
  for (const r of seedRoles) {
    roles.set(r.roleId, { ...r });
  }
  const receipts = new Map<string, PublishReceipt>();

  const roleRepo: RoleRepo = {
    async findById(roleId: string): Promise<RoleRecord | null> {
      const found = roles.get(roleId);
      return found ? { ...found } : null;
    },
    async save(record: RoleRecord): Promise<void> {
      roles.set(record.roleId, { ...record });
    },
  };

  const receiptRepo: ReceiptRepo = {
    async findByIdempotencyKey(key: string): Promise<PublishReceipt | null> {
      const found = receipts.get(key);
      return found ? { ...found } : null;
    },
    async save(receipt: PublishReceipt): Promise<void> {
      receipts.set(receipt.idempotencyKey, { ...receipt });
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date();
    },
  };

  const idGenerator: IdGenerator = {
    next(): string {
      return randomUUID();
    },
  };

  return { roleRepo, receiptRepo, clock, idGenerator };
}

export async function handler(
  raw: unknown,
  deps?: PublishDeps,
): Promise<HandlerResult<PublishRoleResponse>> {
  const validated = validatePublishRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  const effectiveDeps = deps ?? createInMemoryDeps();
  return publishRole(validated.value, effectiveDeps);
}

export default handler;
