import { randomUUID } from 'node:crypto';

export type EntitlementAction = 'list' | 'enable' | 'disable';

export interface EntitlementContext {
  tenantId: string;
  actorId: string;
  roles: string[];
}

export interface EntitlementRecord {
  tenantId: string;
  module: string;
  enabled: boolean;
  expiresAt: string | null;
  updatedAt: string;
}

export interface AuditLogEntry {
  id: string;
  tenantId: string;
  actorId: string;
  action: EntitlementAction;
  module: string;
  enabled: boolean;
  expiresAt: string | null;
  createdAt: string;
}

export interface EntitlementRepo {
  listByTenant(tenantId: string): Promise<EntitlementRecord[]>;
  upsert(record: EntitlementRecord): Promise<EntitlementRecord>;
  appendAudit(entry: AuditLogEntry): Promise<void>;
}

export interface EntitlementDeps {
  repo: EntitlementRepo;
  now?: () => Date;
  newId?: () => string;
}

export interface EntitlementRequest {
  action: EntitlementAction;
  module?: string;
  enabled?: boolean;
  expiresAt?: string | null;
}

export interface EntitlementResponse {
  ok: true;
  modules: string[];
  entitlements: EntitlementRecord[];
}

export type EntitlementErrorCode =
  | 'INVALID_REQUEST'
  | 'FORBIDDEN'
  | 'MODULE_REQUIRED'
  | 'ENABLED_REQUIRED'
  | 'INVALID_EXPIRES_AT';

export class EntitlementError extends Error {
  readonly code: EntitlementErrorCode;
  readonly status: number;

  constructor(code: EntitlementErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'EntitlementError';
    this.code = code;
    this.status = status;
  }
}

const MODULE_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
const WRITE_ROLES = new Set(['admin', 'owner', 'authz-admin']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertContext(ctx: EntitlementContext): void {
  if (ctx == null || typeof ctx !== 'object') {
    throw new EntitlementError('INVALID_REQUEST', 'context is required');
  }
  if (!isNonEmptyString(ctx.tenantId)) {
    throw new EntitlementError('INVALID_REQUEST', 'tenantId is required');
  }
  if (!isNonEmptyString(ctx.actorId)) {
    throw new EntitlementError('INVALID_REQUEST', 'actorId is required');
  }
  if (!Array.isArray(ctx.roles)) {
    throw new EntitlementError('INVALID_REQUEST', 'roles must be an array');
  }
}

function assertWriteRole(ctx: EntitlementContext): void {
  const allowed = ctx.roles.some((role) => WRITE_ROLES.has(role));
  if (!allowed) {
    throw new EntitlementError('FORBIDDEN', 'actor lacks entitlement write role', 403);
  }
}

function parseExpiresAt(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw new EntitlementError('INVALID_EXPIRES_AT', 'expiresAt must be an ISO string or null');
  }
  const ts = Date.parse(raw);
  if (Number.isNaN(ts)) {
    throw new EntitlementError('INVALID_EXPIRES_AT', 'expiresAt is not a valid date');
  }
  return new Date(ts).toISOString();
}

function parseModule(raw: unknown): string {
  if (!isNonEmptyString(raw)) {
    throw new EntitlementError('MODULE_REQUIRED', 'module is required');
  }
  const module = raw.trim();
  if (!MODULE_PATTERN.test(module)) {
    throw new EntitlementError('MODULE_REQUIRED', 'module name is malformed');
  }
  return module;
}

function parseEnabled(raw: unknown): boolean {
  if (typeof raw !== 'boolean') {
    throw new EntitlementError('ENABLED_REQUIRED', 'enabled must be a boolean');
  }
  return raw;
}

function parseAction(raw: unknown): EntitlementAction {
  if (raw === 'list' || raw === 'enable' || raw === 'disable') {
    return raw;
  }
  throw new EntitlementError('INVALID_REQUEST', 'action must be list|enable|disable');
}

function activeModules(records: EntitlementRecord[], now: Date): string[] {
  const nowMs = now.getTime();
  const modules = new Set<string>();
  for (const record of records) {
    if (!record.enabled) {
      continue;
    }
    if (record.expiresAt !== null) {
      const expMs = Date.parse(record.expiresAt);
      if (!Number.isNaN(expMs) && expMs <= nowMs) {
        continue;
      }
    }
    modules.add(record.module);
  }
  return Array.from(modules).sort();
}

export function createEntitlementHandler(deps: EntitlementDeps) {
  if (deps == null || typeof deps !== 'object' || deps.repo == null) {
    throw new EntitlementError('INVALID_REQUEST', 'repo dependency is required');
  }
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  async function list(ctx: EntitlementContext): Promise<EntitlementResponse> {
    const records = await deps.repo.listByTenant(ctx.tenantId);
    const sorted = [...records].sort((a, b) => a.module.localeCompare(b.module));
    return {
      ok: true,
      modules: activeModules(sorted, now()),
      entitlements: sorted,
    };
  }

  async function mutate(
    ctx: EntitlementContext,
    action: 'enable' | 'disable',
    module: string,
    enabled: boolean,
    expiresAt: string | null,
  ): Promise<EntitlementResponse> {
    assertWriteRole(ctx);
    const timestamp = now().toISOString();
    const record: EntitlementRecord = {
      tenantId: ctx.tenantId,
      module,
      enabled,
      expiresAt,
      updatedAt: timestamp,
    };
    await deps.repo.upsert(record);
    await deps.repo.appendAudit({
      id: newId(),
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      action,
      module,
      enabled,
      expiresAt,
      createdAt: timestamp,
    });
    return list(ctx);
  }

  return async function handle(
    ctx: EntitlementContext,
    request: EntitlementRequest,
  ): Promise<EntitlementResponse> {
    assertContext(ctx);
    if (request == null || typeof request !== 'object') {
      throw new EntitlementError('INVALID_REQUEST', 'request body is required');
    }
    const action = parseAction(request.action);
    if (action === 'list') {
      return list(ctx);
    }
    const module = parseModule(request.module);
    const enabled = action === 'enable' ? true : false;
    if (request.enabled !== undefined && request.enabled !== enabled) {
      throw new EntitlementError(
        'ENABLED_REQUIRED',
        `enabled must be ${String(enabled)} for action ${action}`,
      );
    }
    const expiresAt = parseExpiresAt(request.expiresAt);
    return mutate(ctx, action, module, enabled, expiresAt);
  };
}

export type EntitlementHandler = ReturnType<typeof createEntitlementHandler>;
