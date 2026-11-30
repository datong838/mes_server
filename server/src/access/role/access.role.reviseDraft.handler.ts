import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  roleId: string;
  draftVersion: number;
  patch: {
    name?: string;
    description?: string;
    permissions?: string[];
  };
  idempotencyKey?: string;
  actorId?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  roleId: string;
  draftVersion: number;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ROLE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface RoleDraftRecord {
  roleId: string;
  draftVersion: number;
  name: string;
  description: string;
  permissions: string[];
  updatedAt: string;
}

export interface RoleRepo {
  findDraft(roleId: string): Promise<RoleDraftRecord | undefined>;
  saveDraft(record: RoleDraftRecord): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReviseDraftResponse | undefined>;
  saveReceipt(key: string, response: ReviseDraftResponse): Promise<void>;
}

export interface HandlerDeps {
  roleRepo: RoleRepo;
  receiptRepo: ReceiptRepo;
  now?: () => Date;
  newId?: () => string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function validateRequest(input: unknown): HandlerResult | ReviseDraftRequest {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.roleId)) {
    return fail('INVALID_ARGUMENT', 'roleId is required');
  }
  if (typeof raw.draftVersion !== 'number' || !Number.isInteger(raw.draftVersion) || raw.draftVersion < 1) {
    return fail('INVALID_ARGUMENT', 'draftVersion must be a positive integer');
  }
  if (raw.patch == null || typeof raw.patch !== 'object' || Array.isArray(raw.patch)) {
    return fail('INVALID_ARGUMENT', 'patch must be an object');
  }
  const patchRaw = raw.patch as Record<string, unknown>;

  const patch: ReviseDraftRequest['patch'] = {};
  if (patchRaw.name !== undefined) {
    if (!isNonEmptyString(patchRaw.name)) {
      return fail('INVALID_ARGUMENT', 'patch.name must be a non-empty string');
    }
    patch.name = patchRaw.name;
  }
  if (patchRaw.description !== undefined) {
    if (typeof patchRaw.description !== 'string') {
      return fail('INVALID_ARGUMENT', 'patch.description must be a string');
    }
    patch.description = patchRaw.description;
  }
  if (patchRaw.permissions !== undefined) {
    if (!isStringArray(patchRaw.permissions)) {
      return fail('INVALID_ARGUMENT', 'patch.permissions must be a string array');
    }
    patch.permissions = patchRaw.permissions.slice();
  }

  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string');
  }
  if (raw.actorId !== undefined && !isNonEmptyString(raw.actorId)) {
    return fail('INVALID_ARGUMENT', 'actorId must be a non-empty string');
  }

  const request: ReviseDraftRequest = {
    roleId: raw.roleId,
    draftVersion: raw.draftVersion,
    patch,
  };
  if (raw.idempotencyKey !== undefined) {
    request.idempotencyKey = raw.idempotencyKey as string;
  }
  if (raw.actorId !== undefined) {
    request.actorId = raw.actorId as string;
  }
  return request;
}

function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  return async function reviseDraftHandler(input: unknown): Promise<HandlerResult> {
    const validated = validateRequest(input);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerError;
    }
    const request = validated as ReviseDraftRequest;

    const idempotencyKey = request.idempotencyKey ?? `revise:${request.roleId}:${request.draftVersion}:${newId()}`;

    try {
      const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(idempotencyKey);
      if (existingReceipt !== undefined) {
        return { ok: true, data: existingReceipt };
      }

      const draft = await deps.roleRepo.findDraft(request.roleId);
      if (draft === undefined) {
        return fail('ROLE_NOT_FOUND', `role draft not found: ${request.roleId}`);
      }
      if (draft.draftVersion !== request.draftVersion) {
        return fail(
          'VERSION_CONFLICT',
          `draftVersion mismatch: expected ${draft.draftVersion}, got ${request.draftVersion}`,
        );
      }

      const nextName = request.patch.name ?? draft.name;
      const nextDescription = request.patch.description ?? draft.description;
      const nextPermissions = request.patch.permissions ?? draft.permissions;

      const changed =
        nextName !== draft.name ||
        nextDescription !== draft.description ||
        !sameStringArray(nextPermissions, draft.permissions);

      const revisedAt = now().toISOString();
      const resultKind: ResultKind = changed ? 'revised' : 'unchanged';

      if (changed) {
        const updated: RoleDraftRecord = {
          roleId: draft.roleId,
          draftVersion: draft.draftVersion,
          name: nextName,
          description: nextDescription,
          permissions: nextPermissions.slice(),
          updatedAt: revisedAt,
        };
        await deps.roleRepo.saveDraft(updated);
      }

      const response: ReviseDraftResponse = {
        receiptId: newId(),
        idempotencyKey,
        resultKind,
        roleId: draft.roleId,
        draftVersion: draft.draftVersion,
        revisedAt,
      };
      await deps.receiptRepo.saveReceipt(idempotencyKey, response);
      return { ok: true, data: response };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export class InMemoryRoleRepo implements RoleRepo {
  private readonly store = new Map<string, RoleDraftRecord>();

  async findDraft(roleId: string): Promise<RoleDraftRecord | undefined> {
    const record = this.store.get(roleId);
    if (record === undefined) {
      return undefined;
    }
    return { ...record, permissions: record.permissions.slice() };
  }

  async saveDraft(record: RoleDraftRecord): Promise<void> {
    this.store.set(record.roleId, { ...record, permissions: record.permissions.slice() });
  }
}

export class InMemoryReceiptRepo implements ReceiptRepo {
  private readonly store = new Map<string, ReviseDraftResponse>();

  async findByIdempotencyKey(key: string): Promise<ReviseDraftResponse | undefined> {
    const record = this.store.get(key);
    if (record === undefined) {
      return undefined;
    }
    return { ...record };
  }

  async saveReceipt(key: string, response: ReviseDraftResponse): Promise<void> {
    this.store.set(key, { ...response });
  }
}

export const handler = createReviseDraftHandler({
  roleRepo: new InMemoryRoleRepo(),
  receiptRepo: new InMemoryReceiptRepo(),
});
