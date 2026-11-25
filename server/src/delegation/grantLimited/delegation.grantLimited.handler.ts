/**
 * delegation.grantLimited — 受限委托授予（模块 M-delegation / 域 delegation）。
 *
 * 分层：handler（输入校验 + 编排）/ service（业务规则）/ repo（幂等键与来源上限的内存实现）同文件。
 * 契约：cloud/contracts/schemas/delegation.grantLimited.{request,response}.schema.json（已冻结，只读）。
 */
import { createHash, randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 'u21-authority-lifecycle.design.1' as const;

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/* ------------------------------------------------------------------ */
/* 错误与校验结果                                                       */
/* ------------------------------------------------------------------ */

export type DelegationErrorCode =
  | 'INVALID_PAYLOAD'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'SOURCE_ASSIGNMENT_NOT_FOUND'
  | 'ENTRY_OUTSIDE_CEILING'
  | 'VALIDITY_OUTSIDE_CEILING'
  | 'INTERNAL_ERROR';

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class DelegationError extends Error {
  readonly code: DelegationErrorCode;
  readonly status: number;
  readonly details: readonly ValidationIssue[];

  constructor(
    code: DelegationErrorCode,
    status: number,
    message: string,
    details: readonly ValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'DelegationError';
    this.code = code;
    this.status = status;
    this.details = details;
    Object.setPrototypeOf(this, DelegationError.prototype);
  }
}

/* ------------------------------------------------------------------ */
/* 领域类型（与冻结契约字段一一对应）                                   */
/* ------------------------------------------------------------------ */

export interface DocumentRef {
  readonly documentKind: string;
  readonly documentId: string;
  readonly revision: number;
}

export interface ObservedValue {
  readonly value: string;
  readonly observedAt: string;
}

export interface ScopeBody {
  readonly siteId: string;
  readonly lineId?: string;
  readonly areaIds: readonly string[];
}

export interface DelegationEntry {
  readonly entryType: string;
  readonly targetId: string;
}

export interface AuthorityRef {
  readonly authorityKind: string;
  readonly authorityId: string;
}

export interface CommittedControl {
  readonly controlKind: string;
  readonly controlId: string;
  readonly revision: number;
}

export interface GrantLimitedRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly sourceContext: DocumentRef;
  readonly grantorAssignmentControl: ObservedValue;
  readonly sourceAssignmentRevisionId: string;
  readonly grantee: ObservedValue;
  readonly policyRevision: ObservedValue;
  readonly scope: ScopeBody;
  readonly allowedEntries: readonly DelegationEntry[];
  readonly validFrom: string;
  readonly validUntil: string;
  readonly authority: AuthorityRef;
  readonly sourceCeiling: DocumentRef;
}

export interface CreatedEntity {
  readonly kind: 'delegation' | 'scope_revision';
  readonly id: string;
}

export interface GrantLimitedResult {
  readonly created: readonly CreatedEntity[];
  readonly changedControls: readonly CommittedControl[];
  readonly eventIds: readonly string[];
  readonly invalidationTaskIds: readonly string[];
  readonly decisionUsed: DocumentRef;
  readonly businessFactsReversed: false;
  readonly externalEffectsExecuted: false;
}

export interface GrantLimitedResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly receiptId: string;
  readonly completedAt: string;
  readonly result: GrantLimitedResult;
}

/* ------------------------------------------------------------------ */
/* repo：数据访问（内存实现）                                           */
/* ------------------------------------------------------------------ */

export interface CeilingRecord {
  readonly sourceAssignmentRevisionId: string;
  readonly entries: readonly DelegationEntry[];
  readonly validFrom: string;
  readonly validUntil: string;
}

export interface IdempotencyRecord {
  readonly requestHash: string;
  readonly response: GrantLimitedResponse;
}

export interface DelegationRecord {
  readonly id: string;
  readonly request: GrantLimitedRequest;
  readonly grantedAt: string;
}

export interface GrantLimitedRepo {
  getCeiling(sourceAssignmentRevisionId: string): Promise<CeilingRecord | undefined>;
  registerCeiling(record: CeilingRecord): Promise<void>;
  getIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  putIdempotency(idempotencyKey: string, record: IdempotencyRecord): Promise<void>;
  putDelegation(record: DelegationRecord): Promise<void>;
  listDelegations(): Promise<readonly DelegationRecord[]>;
}

export class InMemoryGrantLimitedRepo implements GrantLimitedRepo {
  private readonly ceilings = new Map<string, CeilingRecord>();
  private readonly idempotencyKeys = new Map<string, IdempotencyRecord>();
  private readonly delegations: DelegationRecord[] = [];

  async getCeiling(sourceAssignmentRevisionId: string): Promise<CeilingRecord | undefined> {
    return this.ceilings.get(sourceAssignmentRevisionId);
  }

  async registerCeiling(record: CeilingRecord): Promise<void> {
    this.ceilings.set(record.sourceAssignmentRevisionId, record);
  }

  async getIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    return this.idempotencyKeys.get(idempotencyKey);
  }

  async putIdempotency(idempotencyKey: string, record: IdempotencyRecord): Promise<void> {
    this.idempotencyKeys.set(idempotencyKey, record);
  }

  async putDelegation(record: DelegationRecord): Promise<void> {
    this.delegations.push(record);
  }

  async listDelegations(): Promise<readonly DelegationRecord[]> {
    return [...this.delegations];
  }
}

/* ------------------------------------------------------------------ */
/* 校验工具                                                             */
/* ------------------------------------------------------------------ */

interface StringOptions {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: RegExp;
}

interface IntegerOptions {
  readonly min?: number;
  readonly max?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function invalid(issues: ValidationIssue[]): DelegationError {
  return new DelegationError(
    'INVALID_PAYLOAD',
    400,
    `request validation failed (${issues.length} issue(s))`,
    issues,
  );
}

function readObject(
  value: unknown,
  path: string,
  required: readonly string[],
  optional: readonly string[],
  issues: ValidationIssue[],
): Record<string, unknown> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  const allowed = new Set<string>([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      issues.push({ path: `${path}.${key}`, message: 'is not an allowed property' });
    }
  }
  for (const key of required) {
    if (!hasOwn(value, key)) {
      issues.push({ path: `${path}.${key}`, message: 'is required' });
    }
  }
  return value;
}

function readStringValue(
  raw: unknown,
  path: string,
  options: StringOptions,
  issues: ValidationIssue[],
): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (options.minLength !== undefined && raw.length < options.minLength) {
    issues.push({ path, message: `must contain at least ${options.minLength} character(s)` });
    return undefined;
  }
  if (options.maxLength !== undefined && raw.length > options.maxLength) {
    issues.push({ path, message: `must contain at most ${options.maxLength} character(s)` });
    return undefined;
  }
  if (options.pattern !== undefined && !options.pattern.test(raw)) {
    issues.push({ path, message: `must match ${String(options.pattern)}` });
    return undefined;
  }
  return raw;
}

function readString(
  record: Record<string, unknown>,
  key: string,
  path: string,
  options: StringOptions,
  issues: ValidationIssue[],
): string | undefined {
  const raw = record[key];
  if (raw === undefined) {
    if (hasOwn(record, key)) {
      issues.push({ path, message: 'must be a string' });
    }
    return undefined;
  }
  return readStringValue(raw, path, options, issues);
}

function readInteger(
  record: Record<string, unknown>,
  key: string,
  path: string,
  options: IntegerOptions,
  issues: ValidationIssue[],
): number | undefined {
  const raw = record[key];
  if (raw === undefined) {
    if (hasOwn(record, key)) {
      issues.push({ path, message: 'must be an integer' });
    }
    return undefined;
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    issues.push({ path, message: 'must be an integer' });
    return undefined;
  }
  if (options.min !== undefined && raw < options.min) {
    issues.push({ path, message: `must be >= ${options.min}` });
    return undefined;
  }
  if (options.max !== undefined && raw > options.max) {
    issues.push({ path, message: `must be <= ${options.max}` });
    return undefined;
  }
  return raw;
}

function isValidCalendarDate(value: string): boolean {
  const [yearText = '', monthText = '', dayText = ''] = value.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function readDateTime(
  record: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
): string | undefined {
  const raw = readString(record, key, path, {}, issues);
  if (raw === undefined) {
    return undefined;
  }
  if (!DATE_TIME_PATTERN.test(raw) || Number.isNaN(Date.parse(raw))) {
    issues.push({ path, message: 'must be an RFC 3339 date-time with an explicit offset' });
    return undefined;
  }
  return raw;
}

function readBusinessDate(
  record: Record<string, unknown>,
  key: string,
  path: string,
  issues: ValidationIssue[],
): string | undefined {
  const raw = readString(record, key, path, {}, issues);
  if (raw === undefined) {
    return undefined;
  }
  if (!DATE_PATTERN.test(raw) || !isValidCalendarDate(raw)) {
    issues.push({ path, message: 'must be a valid calendar date (YYYY-MM-DD)' });
    return undefined;
  }
  return raw;
}

function validateDocumentRef(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): DocumentRef | undefined {
  const record = readObject(value, path, ['documentKind', 'documentId', 'revision'], [], issues);
  if (record === undefined) {
    return undefined;
  }
  const documentKind = readString(
    record,
    'documentKind',
    `${path}.documentKind`,
    { minLength: 1, maxLength: 64, pattern: TOKEN_PATTERN },
    issues,
  );
  const documentId = readString(
    record,
    'documentId',
    `${path}.documentId`,
    { pattern: UUID_PATTERN },
    issues,
  );
  const revision = readInteger(
    record,
    'revision',
    `${path}.revision`,
    { min: 1, max: 1_000_000 },
    issues,
  );
  if (documentKind === undefined || documentId === undefined || revision === undefined) {
    return undefined;
  }
  return { documentKind, documentId, revision };
}

function validateObserved(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): ObservedValue | undefined {
  const record = readObject(value, path, ['value', 'observedAt'], [], issues);
  if (record === undefined) {
    return undefined;
  }
  const observed = readString(
    record,
    'value',
    `${path}.value`,
    { minLength: 1, maxLength: 2000 },
    issues,
  );
  const observedAt = readDateTime(record, 'observedAt', `${path}.observedAt`, issues);
  if (observed === undefined || observedAt === undefined) {
    return undefined;
  }
  return { value: observed, observedAt };
}

function validateScope(value: unknown, path: string, issues: ValidationIssue[]): ScopeBody | undefined {
  const record = readObject(value, path, ['siteId', 'areaIds'], ['lineId'], issues);
  if (record === undefined) {
    return undefined;
  }
  const siteId = readString(
    record,
    'siteId',
    `${path}.siteId`,
    { minLength: 1, maxLength: 64, pattern: TOKEN_PATTERN },
    issues,
  );
  const lineId = readString(
    record,
    'lineId',
    `${path}.lineId`,
    { minLength: 1, maxLength: 64, pattern: TOKEN_PATTERN },
    issues,
  );

  const rawAreaIds = record['areaIds'];
  const areaIds: string[] = [];
  let areaIdsComplete = false;
  if (Array.isArray(rawAreaIds)) {
    if (rawAreaIds.length > 200) {
      issues.push({ path: `${path}.areaIds`, message: 'must contain at most 200 item(s)' });
    } else {
      rawAreaIds.forEach((item, index) => {
        const parsed = readStringValue(
          item,
          `${path}.areaIds[${index}]`,
          { minLength: 1, maxLength: 64, pattern: TOKEN_PATTERN },
          issues,
        );
        if (parsed !== undefined) {
          areaIds.push(parsed);
        }
      });
      areaIdsComplete = areaIds.length === rawAreaIds.length;
    }
  } else if (rawAreaIds !== undefined) {
    issues.push({ path: `${path}.areaIds`, message: 'must be an array' });
  }

  if (siteId === undefined || !areaIdsComplete) {
    return undefined;
  }
  if (lineId === undefined) {
    return { siteId, areaIds };
  }
  return { siteId, lineId, areaIds };
}

function validateEntry(value: unknown, path: string, issues: ValidationIssue[]): DelegationEntry | undefined {
  const record = readObject(value, path, ['entryType', 'targetId'], [], issues);
  if (record === undefined) {
    return undefined;
  }
  const entryType = readString(
    record,
    'entryType',
    `${path}.entryType`,
    { minLength: 1, maxLength: 64, pattern: TOKEN_PATTERN },
    issues,
  );
  const targetId = readString(
    record,
    'targetId',
    `${path}.targetId`,
    { pattern: UUID_PATTERN },
    issues,
  );
  if (entryType === undefined || targetId === undefined) {
    return undefined;
  }
  return { entryType, targetId };
}

function validateEntries(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): DelegationEntry[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    issues.push({ path, message: 'must be an array' });
    return undefined;
  }
  if (value.length < 1) {
    issues.push({ path, message: 'must contain at least 1 item(s)' });
    return undefined;
  }
  if (value.length > 500) {
    issues.push({ path, message: 'must contain at most 500 item(s)' });
    return undefined;
  }
  const entries: DelegationEntry[] = [];
  value.forEach((item, index) => {
    const entry = validateEntry(item, `${path}[${index}]`, issues);
    if (entry !== undefined) {
      entries.push(entry);
    }
  });
  if (entries.length !== value.length) {
    return undefined;
  }
  return entries;
}

function validateAuthority(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): AuthorityRef | undefined {
  const record = readObject(value, path, ['authorityKind', 'authorityId'], [], issues);
  if (record === undefined) {
    return undefined;
  }
  const authorityKind = readString(
    record,
    'authorityKind',
    `${path}.authorityKind`,
    { minLength: 1, maxLength: 64, pattern: TOKEN_PATTERN },
    issues,
  );
  const authorityId = readString(
    record,
    'authorityId',
    `${path}.authorityId`,
    { pattern: UUID_PATTERN },
    issues,
  );
  if (authorityKind === undefined || authorityId === undefined) {
    return undefined;
  }
  return { authorityKind, authorityId };
}

function entryKey(entry: DelegationEntry): string {
  return `${entry.entryType}:${entry.targetId}`;
}

const REQUEST_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'sourceContext',
  'grantorAssignmentControl',
  'sourceAssignmentRevisionId',
  'grantee',
  'policyRevision',
  'scope',
  'allowedEntries',
  'validFrom',
  'validUntil',
  'authority',
  'sourceCeiling',
] as const;

/* ------------------------------------------------------------------ */
/* handler：入参校验                                                    */
/* ------------------------------------------------------------------ */

export function validateRequest(input: unknown): GrantLimitedRequest {
  const issues: ValidationIssue[] = [];
  const root = readObject(input, '$', REQUEST_KEYS, [], issues);
  if (root === undefined) {
    throw invalid(issues.length > 0 ? issues : [{ path: '$', message: 'must be an object' }]);
  }

  const schemaVersion = root['schemaVersion'];
  if (schemaVersion !== undefined && schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must equal "${SCHEMA_VERSION}"` });
  }

  const idempotencyKey = readString(
    root,
    'idempotencyKey',
    '$.idempotencyKey',
    { minLength: 1, maxLength: 128 },
    issues,
  );
  if (idempotencyKey !== undefined && idempotencyKey.trim().length === 0) {
    issues.push({ path: '$.idempotencyKey', message: 'must not be blank' });
  }

  const businessDate = readBusinessDate(root, 'businessDate', '$.businessDate', issues);
  const reason = readString(root, 'reason', '$.reason', { minLength: 1, maxLength: 2000 }, issues);
  const sourceContext = validateDocumentRef(root['sourceContext'], '$.sourceContext', issues);
  const grantorAssignmentControl = validateObserved(
    root['grantorAssignmentControl'],
    '$.grantorAssignmentControl',
    issues,
  );
  const sourceAssignmentRevisionId = readString(
    root,
    'sourceAssignmentRevisionId',
    '$.sourceAssignmentRevisionId',
    { pattern: UUID_PATTERN },
    issues,
  );
  const grantee = validateObserved(root['grantee'], '$.grantee', issues);
  const policyRevision = validateObserved(root['policyRevision'], '$.policyRevision', issues);
  const scope = validateScope(root['scope'], '$.scope', issues);
  const allowedEntries = validateEntries(root['allowedEntries'], '$.allowedEntries', issues);
  const validFrom = readDateTime(root, 'validFrom', '$.validFrom', issues);
  const validUntil = readDateTime(root, 'validUntil', '$.validUntil', issues);
  const authority = validateAuthority(root['authority'], '$.authority', issues);
  const sourceCeiling = validateDocumentRef(root['sourceCeiling'], '$.sourceCeiling', issues);

  if (validFrom !== undefined && validUntil !== undefined && Date.parse(validFrom) >= Date.parse(validUntil)) {
    issues.push({ path: '$.validUntil', message: 'must be after $.validFrom' });
  }

  if (allowedEntries !== undefined) {
    const seen = new Set<string>();
    allowedEntries.forEach((entry, index) => {
      const key = entryKey(entry);
      if (seen.has(key)) {
        issues.push({ path: `$.allowedEntries[${index}]`, message: `duplicates entry ${key}` });
      }
      seen.add(key);
    });
  }

  if (issues.length > 0) {
    throw invalid(issues);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: idempotencyKey!,
    businessDate: businessDate!,
    reason: reason!,
    sourceContext: sourceContext!,
    grantorAssignmentControl: grantorAssignmentControl!,
    sourceAssignmentRevisionId: sourceAssignmentRevisionId!,
    grantee: grantee!,
    policyRevision: policyRevision!,
    scope: scope!,
    allowedEntries: allowedEntries!,
    validFrom: validFrom!,
    validUntil: validUntil!,
    authority: authority!,
    sourceCeiling: sourceCeiling!,
  };
}

/* ------------------------------------------------------------------ */
/* service：业务规则                                                    */
/* ------------------------------------------------------------------ */

function canonicalize(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const body = keys
    .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`)
    .join(',');
  return `{${body}}`;
}

function fingerprintRequest(request: GrantLimitedRequest): string {
  return createHash('sha256').update(canonicalize(request), 'utf8').digest('hex');
}

function assertWithinCeiling(request: GrantLimitedRequest, ceiling: CeilingRecord): void {
  const from = Date.parse(request.validFrom);
  const until = Date.parse(request.validUntil);
  const ceilingFrom = Date.parse(ceiling.validFrom);
  const ceilingUntil = Date.parse(ceiling.validUntil);
  if (Number.isNaN(ceilingFrom) || Number.isNaN(ceilingUntil)) {
    throw new DelegationError(
      'INTERNAL_ERROR',
      500,
      'stored source ceiling carries an unparsable validity window',
    );
  }

  if (from < ceilingFrom || until > ceilingUntil) {
    throw new DelegationError(
      'VALIDITY_OUTSIDE_CEILING',
      422,
      'delegation validity window is not contained in the source assignment window',
      [
        { path: '$.validFrom', message: `must be >= ${new Date(ceilingFrom).toISOString()}` },
        { path: '$.validUntil', message: `must be <= ${new Date(ceilingUntil).toISOString()}` },
      ],
    );
  }

  const ceilingKeys = new Set(ceiling.entries.map((entry) => entryKey(entry)));
  const outside = request.allowedEntries.filter((entry) => !ceilingKeys.has(entryKey(entry)));
  if (outside.length > 0) {
    throw new DelegationError(
      'ENTRY_OUTSIDE_CEILING',
      403,
      'allowedEntries exceed the observed source assignment ceiling',
      outside.map((entry) => ({
        path: `$.allowedEntries[${entryKey(entry)}]`,
        message: `${entryKey(entry)} is not covered by source assignment ${request.sourceAssignmentRevisionId}`,
      })),
    );
  }
}

/* ------------------------------------------------------------------ */
/* 幂等串行锁（同一 idempotencyKey 的并发请求按序执行）                 */
/* ------------------------------------------------------------------ */

const keyLocks = new Map<string, Promise<void>>();

async function withKeyLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = keyLocks.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const current = previous.then(() => gate);
  keyLocks.set(key, current);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (keyLocks.get(key) === current) {
      keyLocks.delete(key);
    }
  }
}

/* ------------------------------------------------------------------ */
/* handler：编排                                                        */
/* ------------------------------------------------------------------ */

export interface GrantLimitedDeps {
  readonly repo: GrantLimitedRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export const defaultGrantLimitedRepo = new InMemoryGrantLimitedRepo();

export async function grantLimited(
  input: unknown,
  deps: GrantLimitedDeps = { repo: defaultGrantLimitedRepo },
): Promise<GrantLimitedResponse> {
  const request = validateRequest(input);
  const requestHash = fingerprintRequest(request);

  return withKeyLock(`delegation.grantLimited:${request.idempotencyKey}`, async () => {
    const { repo } = deps;
    const now = deps.now ?? ((): Date => new Date());
    const newId = deps.newId ?? ((): string => randomUUID());

    const existing = await repo.getIdempotency(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestHash !== requestHash) {
        throw new DelegationError(
          'IDEMPOTENCY_KEY_REUSED',
          409,
          `idempotencyKey ${request.idempotencyKey} was already used with a different payload`,
          [{ path: '$.idempotencyKey', message: 'already used with a different payload' }],
        );
      }
      return existing.response;
    }

    const ceiling = await repo.getCeiling(request.sourceAssignmentRevisionId);
    if (ceiling === undefined) {
      throw new DelegationError(
        'SOURCE_ASSIGNMENT_NOT_FOUND',
        404,
        `source assignment revision ${request.sourceAssignmentRevisionId} is unknown`,
        [
          {
            path: '$.sourceAssignmentRevisionId',
            message: 'no observed ceiling registered for this revision',
          },
        ],
      );
    }

    assertWithinCeiling(request, ceiling);

    const completedAt = now().toISOString();
    const delegationId = newId();
    const scopeRevisionId = newId();

    const response: GrantLimitedResponse = {
      schemaVersion: SCHEMA_VERSION,
      receiptId: newId(),
      completedAt,
      result: {
        created: [
          { kind: 'delegation', id: delegationId },
          { kind: 'scope_revision', id: scopeRevisionId },
        ],
        changedControls: [
          { controlKind: 'delegation.validity', controlId: newId(), revision: 1 },
          { controlKind: 'delegation.scope', controlId: newId(), revision: 1 },
        ],
        eventIds: [newId(), newId()],
        invalidationTaskIds: [newId()],
        decisionUsed: {
          documentKind: 'authority.decision',
          documentId: newId(),
          revision: 1,
        },
        businessFactsReversed: false,
        externalEffectsExecuted: false,
      },
    };

    await repo.putDelegation({ id: delegationId, request, grantedAt: completedAt });
    await repo.putIdempotency(request.idempotencyKey, { requestHash, response });
    return response;
  });
}
