import { randomUUID } from 'node:crypto';

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ROLE_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerResult<T> {
  ok: boolean;
  data?: T;
  error?: { code: ErrorCode; message: string };
}

export interface PreviewCopyRequest {
  roleId: string;
  targetName?: string;
  idempotencyKey?: string;
}

export interface PreviewCopyResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'previewCopy';
  roleId: string;
  sourceName: string;
  previewName: string;
  permissionCount: number;
  permissions: string[];
}

export interface RoleSnapshot {
  roleId: string;
  name: string;
  permissions: string[];
}

export interface RoleRepo {
  findById(roleId: string): Promise<RoleSnapshot | null>;
}

export class InMemoryRoleRepo implements RoleRepo {
  private readonly roles: Map<string, RoleSnapshot>;

  constructor(seed: RoleSnapshot[] = []) {
    this.roles = new Map<string, RoleSnapshot>();
    for (const role of seed) {
      this.roles.set(role.roleId, {
        roleId: role.roleId,
        name: role.name,
        permissions: [...role.permissions],
      });
    }
  }

  async findById(roleId: string): Promise<RoleSnapshot | null> {
    const found = this.roles.get(roleId);
    if (!found) {
      return null;
    }
    return {
      roleId: found.roleId,
      name: found.name,
      permissions: [...found.permissions],
    };
  }
}

export interface IdempotencyStore {
  get(key: string): PreviewCopyResponse | undefined;
  set(key: string, value: PreviewCopyResponse): void;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries: Map<string, PreviewCopyResponse>;

  constructor() {
    this.entries = new Map<string, PreviewCopyResponse>();
  }

  get(key: string): PreviewCopyResponse | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: PreviewCopyResponse): void {
    this.entries.set(key, value);
  }
}

export interface PreviewCopyServiceDeps {
  repo: RoleRepo;
  idempotency: IdempotencyStore;
  newId?: () => string;
}

export class PreviewCopyService {
  private readonly repo: RoleRepo;
  private readonly idempotency: IdempotencyStore;
  private readonly newId: () => string;

  constructor(deps: PreviewCopyServiceDeps) {
    this.repo = deps.repo;
    this.idempotency = deps.idempotency;
    this.newId = deps.newId ?? randomUUID;
  }

  async previewCopy(req: PreviewCopyRequest): Promise<HandlerResult<PreviewCopyResponse>> {
    const idempotencyKey = req.idempotencyKey ?? this.newId();

    const existing = this.idempotency.get(idempotencyKey);
    if (existing) {
      return { ok: true, data: existing };
    }

    const role = await this.repo.findById(req.roleId);
    if (!role) {
      return {
        ok: false,
        error: { code: 'ROLE_NOT_FOUND', message: `role not found: ${req.roleId}` },
      };
    }

    const previewName = req.targetName ?? `${role.name} (copy)`;
    const permissions = [...role.permissions];

    const response: PreviewCopyResponse = {
      receiptId: this.newId(),
      idempotencyKey,
      resultKind: 'previewCopy',
      roleId: role.roleId,
      sourceName: role.name,
      previewName,
      permissionCount: permissions.length,
      permissions,
    };

    this.idempotency.set(idempotencyKey, response);
    return { ok: true, data: response };
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<PreviewCopyResponse> | PreviewCopyRequest {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.roleId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'roleId is required and must be a non-empty string' },
    };
  }
  if (raw.targetName !== undefined && !isNonEmptyString(raw.targetName)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'targetName must be a non-empty string when provided' },
    };
  }
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string when provided' },
    };
  }

  const validated: PreviewCopyRequest = { roleId: raw.roleId };
  if (isNonEmptyString(raw.targetName)) {
    validated.targetName = raw.targetName;
  }
  if (isNonEmptyString(raw.idempotencyKey)) {
    validated.idempotencyKey = raw.idempotencyKey;
  }
  return validated;
}

export interface CreateHandlerDeps {
  repo?: RoleRepo;
  idempotency?: IdempotencyStore;
  newId?: () => string;
}

export function createHandler(
  deps: CreateHandlerDeps = {},
): (req: unknown) => Promise<HandlerResult<PreviewCopyResponse>> {
  const service = new PreviewCopyService({
    repo: deps.repo ?? new InMemoryRoleRepo(),
    idempotency: deps.idempotency ?? new InMemoryIdempotencyStore(),
    newId: deps.newId,
  });

  return async function handle(req: unknown): Promise<HandlerResult<PreviewCopyResponse>> {
    const validated = validateRequest(req);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerResult<PreviewCopyResponse>;
    }
    try {
      return await service.previewCopy(validated as PreviewCopyRequest);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export const handler = createHandler();
