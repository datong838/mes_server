import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'mold.recordMaintenanceExpense' as const;
export const SCHEMA_VERSION = 'u24-mold-expense.design.1' as const;

export type CostBasis = 'unknown' | 'no_charge' | 'estimated' | 'actual_source';

export interface SourceArchive {
  schemaRevisionId: string;
  documentRevisionId: string;
  digest: string;
}

export interface MaintenanceRef {
  id: string;
  expectedVersion: string;
}

export type BasisInput =
  | { kind: 'unknown'; amount: null }
  | { kind: 'no_charge'; amount: '0' }
  | { kind: 'estimated'; amount: string };

export interface SetBasisPayload {
  kind: 'set_basis';
  maintenance: MaintenanceRef;
  legalEntityId: string | null;
  costCurrencyCode: string | null;
  policyRevisionId: string;
  sourceArchive: SourceArchive;
  basis: BasisInput;
}

export interface AllocateExpensePayload {
  kind: 'allocate_expense';
  maintenance: MaintenanceRef;
  legalEntityId: string | null;
  costCurrencyCode: string | null;
  sourceArchive: SourceArchive;
  actualAmount: string;
}

export type ExpensePayload = SetBasisPayload | AllocateExpensePayload;

export interface RecordMaintenanceExpenseRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef: string | null;
  dependencySnapshotId: string | null;
  subjectId: string | null;
  payload: ExpensePayload;
}

export interface MaintenanceSnapshot {
  maintenanceId: string;
  maintenanceVersion: string;
  legalEntityId: string | null;
  costCurrencyCode: string | null;
  costBasis: CostBasis;
  costAmount: string | null;
  stateSourceArchive: SourceArchive;
}

export interface BasisRecordedResult {
  kind: 'basis_recorded';
  maintenance: MaintenanceSnapshot;
}

export interface ExpenseAllocatedResult {
  kind: 'expense_allocated';
  maintenance: MaintenanceSnapshot;
}

export type ExpenseResult = BasisRecordedResult | ExpenseAllocatedResult;

export interface Receipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  requestDigest: string;
  completedAt: string;
  replayed: false;
}

export interface RecordMaintenanceExpenseResponse {
  schemaVersion: typeof SCHEMA_VERSION;
  status: 'completed';
  receipt: Receipt;
  result: ExpenseResult;
}

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'MAINTENANCE_NOT_FOUND';

export interface DomainError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: DomainError };

/* ------------------------------------------------------------------ */
/* repo (data access)                                                  */
/* ------------------------------------------------------------------ */

export interface MaintenanceRecord {
  id: string;
  version: bigint;
  legalEntityId: string | null;
  costCurrencyCode: string | null;
  costBasis: CostBasis;
  costAmount: string | null;
  stateSourceArchive: SourceArchive;
}

export interface StoredReceipt {
  requestDigest: string;
  response: RecordMaintenanceExpenseResponse;
}

export interface MoldExpenseRepo {
  getMaintenance(id: string): Promise<MaintenanceRecord | undefined>;
  saveMaintenance(record: MaintenanceRecord): Promise<void>;
  getReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined>;
  saveReceipt(idempotencyKey: string, stored: StoredReceipt): Promise<void>;
}

export interface InMemoryRepoOptions {
  maintenances?: readonly MaintenanceRecord[];
}

function cloneRecord(record: MaintenanceRecord): MaintenanceRecord {
  return { ...record, stateSourceArchive: { ...record.stateSourceArchive } };
}

export function createInMemoryRepo(options: InMemoryRepoOptions = {}): MoldExpenseRepo {
  const maintenances = new Map<string, MaintenanceRecord>();
  for (const record of options.maintenances ?? []) {
    maintenances.set(record.id, cloneRecord(record));
  }
  const receipts = new Map<string, StoredReceipt>();
  return {
    async getMaintenance(id: string): Promise<MaintenanceRecord | undefined> {
      const record = maintenances.get(id);
      return record === undefined ? undefined : cloneRecord(record);
    },
    async saveMaintenance(record: MaintenanceRecord): Promise<void> {
      maintenances.set(record.id, cloneRecord(record));
    },
    async getReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
      return receipts.get(idempotencyKey);
    },
    async saveReceipt(idempotencyKey: string, stored: StoredReceipt): Promise<void> {
      receipts.set(idempotencyKey, stored);
    },
  };
}

/* ------------------------------------------------------------------ */
/* input validation                                                    */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const VERSION_RE = /^[1-9][0-9]{0,18}$/;
const AMOUNT_RE = /^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,4})?$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 10) === value;
}

function invalid(message: string, issues?: string[]): { ok: false; error: DomainError } {
  const error: DomainError = { code: 'INVALID_REQUEST', message };
  if (issues !== undefined && issues.length > 0) {
    error.details = { issues };
  }
  return { ok: false, error };
}

function readMaintenanceRef(raw: unknown, issues: string[]): MaintenanceRef | null {
  if (!isPlainObject(raw)) {
    issues.push('payload.maintenance must be an object');
    return null;
  }
  const id = raw['id'];
  const expectedVersion = raw['expectedVersion'];
  let valid = true;
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    issues.push('payload.maintenance.id must be a uuid');
    valid = false;
  }
  if (typeof expectedVersion !== 'string' || !VERSION_RE.test(expectedVersion)) {
    issues.push('payload.maintenance.expectedVersion must be a positive integer string');
    valid = false;
  }
  if (!valid) return null;
  return { id: id as string, expectedVersion: expectedVersion as string };
}

function readSourceArchive(raw: unknown, issues: string[]): SourceArchive | null {
  if (!isPlainObject(raw)) {
    issues.push('payload.sourceArchive must be an object');
    return null;
  }
  const schemaRevisionId = raw['schemaRevisionId'];
  const documentRevisionId = raw['documentRevisionId'];
  const digest = raw['digest'];
  let valid = true;
  if (typeof schemaRevisionId !== 'string' || !UUID_RE.test(schemaRevisionId)) {
    issues.push('payload.sourceArchive.schemaRevisionId must be a uuid');
    valid = false;
  }
  if (typeof documentRevisionId !== 'string' || !UUID_RE.test(documentRevisionId)) {
    issues.push('payload.sourceArchive.documentRevisionId must be a uuid');
    valid = false;
  }
  if (typeof digest !== 'string' || !DIGEST_RE.test(digest)) {
    issues.push('payload.sourceArchive.digest must be a lowercase sha256 hex digest');
    valid = false;
  }
  if (!valid) return null;
  return {
    schemaRevisionId: schemaRevisionId as string,
    documentRevisionId: documentRevisionId as string,
    digest: digest as string,
  };
}

function readBasis(raw: unknown, issues: string[]): BasisInput | null {
  if (!isPlainObject(raw)) {
    issues.push('payload.basis must be an object');
    return null;
  }
  const kind = raw['kind'];
  const amount = raw['amount'];
  if (kind === 'unknown') {
    if (amount !== null) {
      issues.push('payload.basis.amount must be null when kind is "unknown"');
      return null;
    }
    return { kind: 'unknown', amount: null };
  }
  if (kind === 'no_charge') {
    if (amount !== '0') {
      issues.push('payload.basis.amount must be "0" when kind is "no_charge"');
      return null;
    }
    return { kind: 'no_charge', amount: '0' };
  }
  if (kind === 'estimated') {
    if (typeof amount !== 'string' || !AMOUNT_RE.test(amount)) {
      issues.push('payload.basis.amount must be a decimal string when kind is "estimated"');
      return null;
    }
    return { kind: 'estimated', amount };
  }
  issues.push('payload.basis.kind must be one of unknown, no_charge, estimated');
  return null;
}

function validatePayload(raw: unknown, issues: string[]): ExpensePayload | null {
  if (!isPlainObject(raw)) {
    issues.push('payload must be an object');
    return null;
  }
  const kind = raw['kind'];
  if (kind !== 'set_basis' && kind !== 'allocate_expense') {
    issues.push('payload.kind must be "set_basis" or "allocate_expense"');
    return null;
  }
  const maintenance = readMaintenanceRef(raw['maintenance'], issues);
  if (maintenance === null) return null;

  const rawLegalEntityId = raw['legalEntityId'];
  let legalEntityId: string | null = null;
  if (rawLegalEntityId === null || rawLegalEntityId === undefined) {
    legalEntityId = null;
  } else if (typeof rawLegalEntityId === 'string' && UUID_RE.test(rawLegalEntityId)) {
    legalEntityId = rawLegalEntityId;
  } else {
    issues.push('payload.legalEntityId must be a uuid or null');
  }

  const rawCurrency = raw['costCurrencyCode'];
  let costCurrencyCode: string | null = null;
  if (rawCurrency === null || rawCurrency === undefined) {
    costCurrencyCode = null;
  } else if (typeof rawCurrency === 'string' && CURRENCY_RE.test(rawCurrency)) {
    costCurrencyCode = rawCurrency;
  } else {
    issues.push('payload.costCurrencyCode must be an uppercase ISO-4217 code or null');
  }

  const sourceArchive = readSourceArchive(raw['sourceArchive'], issues);
  if (sourceArchive === null) return null;

  if (kind === 'set_basis') {
    const policyRevisionId = raw['policyRevisionId'];
    if (typeof policyRevisionId !== 'string' || !UUID_RE.test(policyRevisionId)) {
      issues.push('payload.policyRevisionId must be a uuid');
      return null;
    }
    const basis = readBasis(raw['basis'], issues);
    if (basis === null) return null;
    if (basis.kind !== 'unknown') {
      if (legalEntityId === null) {
        issues.push('payload.legalEntityId is required when basis.kind is "no_charge" or "estimated"');
        return null;
      }
      if (costCurrencyCode === null) {
        issues.push('payload.costCurrencyCode is required when basis.kind is "no_charge" or "estimated"');
        return null;
      }
    }
    return {
      kind: 'set_basis',
      maintenance,
      legalEntityId,
      costCurrencyCode,
      policyRevisionId,
      sourceArchive,
      basis,
    };
  }

  const actualAmount = raw['actualAmount'];
  if (typeof actualAmount !== 'string' || !AMOUNT_RE.test(actualAmount)) {
    issues.push('payload.actualAmount must be a decimal string');
    return null;
  }
  return {
    kind: 'allocate_expense',
    maintenance,
    legalEntityId,
    costCurrencyCode,
    sourceArchive,
    actualAmount,
  };
}

export function validateRequest(raw: unknown): Result<RecordMaintenanceExpenseRequest> {
  if (!isPlainObject(raw)) {
    return invalid('request body must be a JSON object');
  }
  const issues: string[] = [];

  if (raw['schemaVersion'] !== SCHEMA_VERSION) {
    issues.push(`schemaVersion must equal "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = raw['idempotencyKey'];
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 128) {
    issues.push('idempotencyKey must be a non-empty string of at most 128 characters');
  }

  const businessDate = raw['businessDate'];
  if (typeof businessDate !== 'string' || !isCalendarDate(businessDate)) {
    issues.push('businessDate must be a valid calendar date (YYYY-MM-DD)');
  }

  const reason = raw['reason'];
  if (typeof reason !== 'string' || reason.length < 1 || reason.length > 2000) {
    issues.push('reason must be a non-empty string of at most 2000 characters');
  }

  const approvalRefRaw = raw['approvalRef'];
  if (
    approvalRefRaw !== undefined &&
    approvalRefRaw !== null &&
    (typeof approvalRefRaw !== 'string' || !UUID_RE.test(approvalRefRaw))
  ) {
    issues.push('approvalRef must be a uuid when provided');
  }

  const dependencySnapshotIdRaw = raw['dependencySnapshotId'];
  if (
    dependencySnapshotIdRaw !== undefined &&
    dependencySnapshotIdRaw !== null &&
    (typeof dependencySnapshotIdRaw !== 'string' || !UUID_RE.test(dependencySnapshotIdRaw))
  ) {
    issues.push('dependencySnapshotId must be a uuid when provided');
  }

  const subjectIdRaw = raw['subjectId'];
  if (
    subjectIdRaw !== undefined &&
    subjectIdRaw !== null &&
    (typeof subjectIdRaw !== 'string' || !UUID_RE.test(subjectIdRaw))
  ) {
    issues.push('subjectId must be a uuid when provided');
  }

  const payload = validatePayload(raw['payload'], issues);

  if (issues.length > 0 || payload === null) {
    return invalid('request validation failed', issues);
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: idempotencyKey as string,
      businessDate: businessDate as string,
      reason: reason as string,
      approvalRef: typeof approvalRefRaw === 'string' ? approvalRefRaw : null,
      dependencySnapshotId: typeof dependencySnapshotIdRaw === 'string' ? dependencySnapshotIdRaw : null,
      subjectId: typeof subjectIdRaw === 'string' ? subjectIdRaw : null,
      payload,
    },
  };
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function canonicalize(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const parts = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
  return `{${parts.join(',')}}`;
}

export function requestDigestOf(request: RecordMaintenanceExpenseRequest): string {
  return createHash('sha256').update(canonicalize(request), 'utf8').digest('hex');
}

function formatCompletedAt(date: Date): string {
  const iso = date.toISOString();
  const base = iso.slice(0, 19);
  const millis = String(date.getUTCMilliseconds()).padStart(3, '0');
  return `${base}.${millis}000Z`;
}

/* ------------------------------------------------------------------ */
/* handler (validation + orchestration)                                */
/* ------------------------------------------------------------------ */

export interface HandlerDeps {
  repo: MoldExpenseRepo;
  now?: () => Date;
  generateId?: () => string;
}

export async function recordMaintenanceExpense(
  raw: unknown,
  deps: HandlerDeps,
): Promise<Result<RecordMaintenanceExpenseResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  const request = validated.value;
  const requestDigest = requestDigestOf(request);

  const stored = await deps.repo.getReceipt(request.idempotencyKey);
  if (stored !== undefined) {
    if (stored.requestDigest !== requestDigest) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: `idempotencyKey "${request.idempotencyKey}" was already used with a different request payload`,
          details: { idempotencyKey: request.idempotencyKey },
        },
      };
    }
    return { ok: true, value: stored.response };
  }

  const payload = request.payload;
  const current = await deps.repo.getMaintenance(payload.maintenance.id);
  if (current === undefined) {
    return {
      ok: false,
      error: {
        code: 'MAINTENANCE_NOT_FOUND',
        message: `maintenance "${payload.maintenance.id}" does not exist`,
        details: { maintenanceId: payload.maintenance.id },
      },
    };
  }

  const actualVersion = current.version.toString();
  if (actualVersion !== payload.maintenance.expectedVersion) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: `maintenance "${current.id}" is at version ${actualVersion}, expected ${payload.maintenance.expectedVersion}`,
        details: { expectedVersion: payload.maintenance.expectedVersion, actualVersion },
      },
    };
  }

  const nextVersion = current.version + 1n;
  const costBasis: CostBasis =
    payload.kind === 'set_basis' ? payload.basis.kind : 'actual_source';
  const costAmount: string | null =
    payload.kind === 'set_basis'
      ? payload.basis.kind === 'unknown'
        ? null
        : payload.basis.amount
      : payload.actualAmount;

  const snapshot: MaintenanceSnapshot = {
    maintenanceId: current.id,
    maintenanceVersion: nextVersion.toString(),
    legalEntityId: payload.legalEntityId,
    costCurrencyCode: payload.costCurrencyCode,
    costBasis,
    costAmount,
    stateSourceArchive: { ...payload.sourceArchive },
  };

  await deps.repo.saveMaintenance({
    id: current.id,
    version: nextVersion,
    legalEntityId: snapshot.legalEntityId,
    costCurrencyCode: snapshot.costCurrencyCode,
    costBasis: snapshot.costBasis,
    costAmount: snapshot.costAmount,
    stateSourceArchive: { ...snapshot.stateSourceArchive },
  });

  const clock = deps.now ?? (() => new Date());
  const generateId = deps.generateId ?? randomUUID;

  const result: ExpenseResult =
    payload.kind === 'set_basis'
      ? { kind: 'basis_recorded', maintenance: snapshot }
      : { kind: 'expense_allocated', maintenance: snapshot };

  const response: RecordMaintenanceExpenseResponse = {
    schemaVersion: SCHEMA_VERSION,
    status: 'completed',
    receipt: {
      receiptId: generateId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      requestDigest,
      completedAt: formatCompletedAt(clock()),
      replayed: false,
    },
    result,
  };

  await deps.repo.saveReceipt(request.idempotencyKey, { requestDigest, response });

  return { ok: true, value: response };
}

export const handler = recordMaintenanceExpense;
