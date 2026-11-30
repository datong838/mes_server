import { randomUUID } from 'node:crypto';

export type PartitionMode = 'NONE' | 'YEAR' | 'MONTH';

export type PolicyStatus = 'draft' | 'active';

export interface PartitionPolicyRecord {
  tenant_id: string;
  table_name: string;
  mode: PartitionMode;
  effective_from: string;
  route_key: string;
  status: PolicyStatus;
  updated_at: string;
}

export interface TableColumnMeta {
  name: string;
  nullable: boolean;
  generated: boolean;
}

export interface TableMeta {
  table_name: string;
  columns: TableColumnMeta[];
}

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'TENANT_MISMATCH'
  | 'TABLE_NOT_FOUND'
  | 'INVALID_MODE'
  | 'INVALID_EFFECTIVE_FROM'
  | 'EFFECTIVE_FROM_TOO_EARLY'
  | 'INVALID_ROUTE_KEY'
  | 'DRAFT_CONFLICT';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess<T> {
  ok: true;
  data: T;
}

export type HandlerResult<T> = HandlerSuccess<T> | HandlerError;

export interface SetPlanInput {
  tenant_id: string;
  table_name: string;
  mode: PartitionMode;
  effective_from: string;
  route_key?: string;
}

export interface ValidatedSetPlanInput {
  tenant_id: string;
  table_name: string;
  mode: PartitionMode;
  effective_from: string;
  route_key: string;
}

export interface PartitionPolicyRepo {
  getTableMeta(tableName: string): Promise<TableMeta | null>;
  listByTenantAndTable(tenantId: string, tableName: string): Promise<PartitionPolicyRecord[]>;
  upsertDraft(record: PartitionPolicyRecord): Promise<PartitionPolicyRecord>;
}

export interface SetPlanDeps {
  repo: PartitionPolicyRepo;
  now?: () => Date;
  newId?: () => string;
}

export interface AuthContext {
  tenant_id: string;
}

const MODES: readonly PartitionMode[] = ['NONE', 'YEAR', 'MONTH'];
const FORCED_ROUTE_KEY = 'created_at';
const EFFECTIVE_FROM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function validateInput(
  input: SetPlanInput,
  auth: AuthContext,
): HandlerResult<ValidatedSetPlanInput> {
  if (input == null || typeof input !== 'object') {
    return { ok: false, code: 'INVALID_INPUT', message: 'input must be an object' };
  }
  if (typeof input.tenant_id !== 'string' || input.tenant_id.trim() === '') {
    return { ok: false, code: 'INVALID_INPUT', message: 'tenant_id is required' };
  }
  if (auth == null || typeof auth.tenant_id !== 'string' || auth.tenant_id.trim() === '') {
    return { ok: false, code: 'INVALID_INPUT', message: 'auth tenant is required' };
  }
  if (input.tenant_id !== auth.tenant_id) {
    return {
      ok: false,
      code: 'TENANT_MISMATCH',
      message: 'tenant_id must match authenticated tenant',
    };
  }
  if (typeof input.table_name !== 'string' || input.table_name.trim() === '') {
    return { ok: false, code: 'INVALID_INPUT', message: 'table_name is required' };
  }
  if (typeof input.mode !== 'string' || !MODES.includes(input.mode as PartitionMode)) {
    return {
      ok: false,
      code: 'INVALID_MODE',
      message: 'mode must be one of NONE, YEAR, MONTH',
    };
  }
  if (typeof input.effective_from !== 'string' || !EFFECTIVE_FROM_RE.test(input.effective_from)) {
    return {
      ok: false,
      code: 'INVALID_EFFECTIVE_FROM',
      message: 'effective_from must be YYYY-MM',
    };
  }
  const routeKey = input.route_key == null ? FORCED_ROUTE_KEY : input.route_key;
  if (typeof routeKey !== 'string' || routeKey.trim() === '') {
    return { ok: false, code: 'INVALID_ROUTE_KEY', message: 'route_key must not be empty' };
  }
  if (routeKey !== FORCED_ROUTE_KEY) {
    return {
      ok: false,
      code: 'INVALID_ROUTE_KEY',
      message: 'route_key is forced to created_at',
    };
  }
  return {
    ok: true,
    data: {
      tenant_id: input.tenant_id,
      table_name: input.table_name,
      mode: input.mode as PartitionMode,
      effective_from: input.effective_from,
      route_key: routeKey,
    },
  };
}

function currentYearMonth(now: Date): string {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  return `${y}-${m < 10 ? `0${m}` : `${m}`}`;
}

export async function setPlan(
  input: SetPlanInput,
  auth: AuthContext,
  deps: SetPlanDeps,
): Promise<HandlerResult<PartitionPolicyRecord>> {
  const validated = validateInput(input, auth);
  if (!validated.ok) {
    return validated;
  }
  const v = validated.data;

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;
  void newId;

  const tableMeta = await deps.repo.getTableMeta(v.table_name);
  if (tableMeta == null) {
    return { ok: false, code: 'TABLE_NOT_FOUND', message: `table ${v.table_name} not found` };
  }

  const routeColumn = tableMeta.columns.find((c) => c.name === v.route_key);
  if (routeColumn == null) {
    return {
      ok: false,
      code: 'INVALID_ROUTE_KEY',
      message: `route_key ${v.route_key} does not exist on table`,
    };
  }
  if (routeColumn.generated) {
    return {
      ok: false,
      code: 'INVALID_ROUTE_KEY',
      message: 'route_key must not be a generated column',
    };
  }
  if (routeColumn.nullable) {
    return {
      ok: false,
      code: 'INVALID_ROUTE_KEY',
      message: 'route_key must not be nullable',
    };
  }

  const nowDate = now();
  const currentYm = currentYearMonth(nowDate);
  if (v.effective_from < currentYm) {
    return {
      ok: false,
      code: 'EFFECTIVE_FROM_TOO_EARLY',
      message: `effective_from ${v.effective_from} is earlier than current month ${currentYm}`,
    };
  }

  const existing = await deps.repo.listByTenantAndTable(v.tenant_id, v.table_name);
  const draft = existing.find((r) => r.status === 'draft');
  if (draft != null) {
    if (draft.mode === v.mode && draft.effective_from === v.effective_from) {
      return { ok: true, data: draft };
    }
    return {
      ok: false,
      code: 'DRAFT_CONFLICT',
      message: 'a draft already exists for this tenant and table',
    };
  }

  const record: PartitionPolicyRecord = {
    tenant_id: v.tenant_id,
    table_name: v.table_name,
    mode: v.mode,
    effective_from: v.effective_from,
    route_key: v.route_key,
    status: 'draft',
    updated_at: nowDate.toISOString(),
  };
  const saved = await deps.repo.upsertDraft(record);
  return { ok: true, data: saved };
}

export function createSetPlanHandler(deps: SetPlanDeps) {
  return async function handler(
    input: SetPlanInput,
    auth: AuthContext,
  ): Promise<HandlerResult<PartitionPolicyRecord>> {
    return setPlan(input, auth, deps);
  };
}
