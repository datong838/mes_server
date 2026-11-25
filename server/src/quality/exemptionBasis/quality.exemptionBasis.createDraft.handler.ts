/**
 * quality.exemptionBasis.createDraft
 *
 * Layering (single-file, explicit boundaries):
 *  - validation   : request schema guard (frozen contract) -> typed command + FieldIssue[]
 *  - repo         : idempotency records / draft rows / inventory balance CAS versions
 *  - service      : idempotent command execution + CAS check + receipt building
 *  - handler      : orchestration, error-code mapping, INTERNAL_ERROR containment
 */
import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'quality.exemptionBasis.createDraft' as const;
export const SCHEMA_VERSION = 'u21-exemption-candidate.1' as const;
export const RESULT_KIND = 'exemption_basis_draft_created' as const;

export const COMPLETED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const MAX_BIGINT = 9223372036854775807n;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const MAX_REASON_LENGTH = 2000;
const MAX_QUALITY_SET_MEMBERS = 1000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL_PATTERN = /^[0-9]+$/;

/* ------------------------------------------------------------------ types */

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'BUSINESS_RULE_VIOLATION'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export interface FieldIssue {
  path: string;
  message: string;
}

export interface CommandError {
  code: ErrorCode;
  message: string;
  details: FieldIssue[];
}

export type BasisMode = 'quality_set_scope' | 'item_policy_scope';

export type ExemptionScope =
  | { purpose: 'production' }
  | { purpose: 'specified_customer'; customerId: string }
  | { purpose: 'specified_operation'; workOperationId: string };

export interface SourceBalanceRef {
  id: string;
  expectedVersion: string;
}

export interface ExemptionCandidateContent {
  lotId: string;
  itemId: string;
  siteId: string;
  legalEntityId: string;
  sourceBalance: SourceBalanceRef;
  basisMode: BasisMode;
  qualitySetRevisionId: string | null;
  specRevisionId: string | null;
  routeRevisionId: string | null;
  qualitySetMemberIds: string[];
  scopePolicyRevisionId: string;
  scope: ExemptionScope;
  authorizedQuantity: Record<string, unknown> | null;
}

export interface ExemptionCandidatePayload {
  content: ExemptionCandidateContent;
}

export interface CreateDraftCommand {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: ExemptionCandidatePayload;
}

export type AffectedObjectType =
  | 'domain_draft'
  | 'quality_exemption_basis_control'
  | 'approval_command_binding'
  | 'inventory_balance'
  | 'inventory_dimension_balance'
  | 'inventory_dimension_availability_state';

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: { kind: 'cas'; committedVersion: string };
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: typeof RESULT_KIND;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftResult {
  draftId: string;
  draftRevisionId: string;
  version: string;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
  result: CreateDraftResult;
}

export type CommandOutcome =
  | { ok: true; value: CreateDraftResponse }
  | { ok: false; error: CommandError };

export type ValidationResult =
  | { ok: true; value: CreateDraftCommand }
  | { ok: false; issues: FieldIssue[] };

/* ------------------------------------------------------------- primitives */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: FieldIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `${path}.${key}`, message: `unexpected property "${key}"` });
    }
  }
}

function isValidDateString(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    return false;
  }
  return parsed.toISOString().slice(0, 10) === value;
}

function requireBoundedString(
  obj: Record<string, unknown>,
  field: string,
  path: string,
  min: number,
  max: number,
  issues: FieldIssue[],
): string | null {
  const raw = obj[field];
  if (typeof raw !== 'string') {
    issues.push({ path, message: `${field} must be a string` });
    return null;
  }
  if (raw.length < min || raw.length > max) {
    issues.push({ path, message: `${field} length must be between ${min} and ${max}` });
    return null;
  }
  return raw;
}

function requireUuid(
  obj: Record<string, unknown>,
  field: string,
  path: string,
  issues: FieldIssue[],
): string | null {
  const raw = obj[field];
  if (typeof raw !== 'string' || !UUID_PATTERN.test(raw)) {
    issues.push({ path, message: `${field} must be a UUID string` });
    return null;
  }
  return raw;
}

function readNullableUuid(
  obj: Record<string, unknown>,
  field: string,
  path: string,
  issues: FieldIssue[],
): { ok: boolean; value: string | null } {
  const raw = obj[field];
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw === 'string' && UUID_PATTERN.test(raw)) {
    return { ok: true, value: raw };
  }
  issues.push({ path, message: `${field} must be a UUID string or null` });
  return { ok: false, value: null };
}

function readPositiveBigintString(
  obj: Record<string, unknown>,
  field: string,
  path: string,
  issues: FieldIssue[],
): { ok: boolean; value: string | null } {
  const raw = obj[field];
  if (typeof raw !== 'string') {
    issues.push({ path, message: `${field} must be a decimal string (positive BIGINT, not a JS number)` });
    return { ok: false, value: null };
  }
  if (raw.length === 0 || raw.length > 19 || !DECIMAL_PATTERN.test(raw)) {
    issues.push({ path, message: `${field} must be 1-19 decimal digits` });
    return { ok: false, value: null };
  }
  if (raw.length > 1 && raw.startsWith('0')) {
    issues.push({ path, message: `${field} must not contain leading zeros` });
    return { ok: false, value: null };
  }
  const parsed = BigInt(raw);
  if (parsed <= 0n || parsed > MAX_BIGINT) {
    issues.push({ path, message: `${field} must be within the positive BIGINT range` });
    return { ok: false, value: null };
  }
  return { ok: true, value: raw };
}

function readScope(
  raw: unknown,
  path: string,
  issues: FieldIssue[],
): { ok: boolean; value: ExemptionScope | null } {
  if (!isPlainObject(raw)) {
    issues.push({ path, message: 'scope must be an object' });
    return { ok: false, value: null };
  }
  const purpose = raw['purpose'];
  if (purpose === 'production') {
    rejectUnknownKeys(raw, ['purpose'], path, issues);
    return { ok: true, value: { purpose: 'production' } };
  }
  if (purpose === 'specified_customer') {
    rejectUnknownKeys(raw, ['purpose', 'customerId'], path, issues);
    const customerId = raw['customerId'];
    if (typeof customerId !== 'string' || !UUID_PATTERN.test(customerId)) {
      issues.push({ path: `${path}.customerId`, message: 'customerId must be a UUID string' });
      return { ok: false, value: null };
    }
    return { ok: true, value: { purpose: 'specified_customer', customerId } };
  }
  if (purpose === 'specified_operation') {
    rejectUnknownKeys(raw, ['purpose', 'workOperationId'], path, issues);
    const workOperationId = raw['workOperationId'];
    if (typeof workOperationId !== 'string' || !UUID_PATTERN.test(workOperationId)) {
      issues.push({ path: `${path}.workOperationId`, message: 'workOperationId must be a UUID string' });
      return { ok: false, value: null };
    }
    return { ok: true, value: { purpose: 'specified_operation', workOperationId } };
  }
  issues.push({
    path: `${path}.purpose`,
    message: 'purpose must be one of production | specified_customer | specified_operation',
  });
  return { ok: false, value: null };
}

function readQualitySetMemberIds(
  content: Record<string, unknown>,
  issues: FieldIssue[],
): string[] | null {
  const path = '$.payload.content.qualitySetMemberIds';
  const raw = content['qualitySetMemberIds'];
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    issues.push({ path, message: 'qualitySetMemberIds must be an array' });
    return null;
  }
  if (raw.length > MAX_QUALITY_SET_MEMBERS) {
    issues.push({ path, message: `qualitySetMemberIds must contain at most ${MAX_QUALITY_SET_MEMBERS} items` });
    return null;
  }
  const seen = new Set<string>();
  const collected: string[] = [];
  let ok = true;
  raw.forEach((entry, index) => {
    if (typeof entry !== 'string' || !UUID_PATTERN.test(entry)) {
      issues.push({ path: `${path}[${index}]`, message: 'member id must be a UUID string' });
      ok = false;
      return;
    }
    if (seen.has(entry)) {
      issues.push({ path: `${path}[${index}]`, message: 'qualitySetMemberIds must be unique' });
      ok = false;
      return;
    }
    seen.add(entry);
    collected.push(entry);
  });
  return ok ? collected : null;
}

/* ------------------------------------------------------------- validation */

const ROOT_KEYS = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'] as const;
const PAYLOAD_KEYS = ['content'] as const;
const CONTENT_KEYS = [
  'lotId',
  'itemId',
  'siteId',
  'legalEntityId',
  'sourceBalance',
  'basisMode',
  'qualitySetRevisionId',
  'specRevisionId',
  'routeRevisionId',
  'qualitySetMemberIds',
  'scopePolicyRevisionId',
  'scope',
  'authorizedQuantity',
] as const;

function validatePayload(raw: unknown, issues: FieldIssue[]): ExemptionCandidatePayload | null {
  if (!isPlainObject(raw)) {
    issues.push({ path: '$.payload', message: 'payload must be an object' });
    return null;
  }
  rejectUnknownKeys(raw, PAYLOAD_KEYS, '$.payload', issues);

  const contentRaw = raw['content'];
  if (!isPlainObject(contentRaw)) {
    issues.push({ path: '$.payload.content', message: 'content must be an object' });
    return null;
  }
  rejectUnknownKeys(contentRaw, CONTENT_KEYS, '$.payload.content', issues);

  const issueFloor = issues.length;

  const lotId = requireUuid(contentRaw, 'lotId', '$.payload.content.lotId', issues);
  const itemId = requireUuid(contentRaw, 'itemId', '$.payload.content.itemId', issues);
  const siteId = requireUuid(contentRaw, 'siteId', '$.payload.content.siteId', issues);
  const legalEntityId = requireUuid(contentRaw, 'legalEntityId', '$.payload.content.legalEntityId', issues);

  let sourceBalance: SourceBalanceRef | null = null;
  const sourceBalanceRaw = contentRaw['sourceBalance'];
  if (!isPlainObject(sourceBalanceRaw)) {
    issues.push({ path: '$.payload.content.sourceBalance', message: 'sourceBalance must be an object' });
  } else {
    rejectUnknownKeys(sourceBalanceRaw, ['id', 'expectedVersion'], '$.payload.content.sourceBalance', issues);
    const balanceId = requireUuid(
      sourceBalanceRaw,
      'id',
      '$.payload.content.sourceBalance.id',
      issues,
    );
    const expectedVersion = readPositiveBigintString(
      sourceBalanceRaw,
      'expectedVersion',
      '$.payload.content.sourceBalance.expectedVersion',
      issues,
    );
    if (balanceId !== null && expectedVersion.ok && expectedVersion.value !== null) {
      sourceBalance = { id: balanceId, expectedVersion: expectedVersion.value };
    }
  }

  const basisModeRaw = contentRaw['basisMode'];
  let basisMode: BasisMode | null = null;
  if (basisModeRaw === 'quality_set_scope' || basisModeRaw === 'item_policy_scope') {
    basisMode = basisModeRaw;
  } else {
    issues.push({
      path: '$.payload.content.basisMode',
      message: 'basisMode must be "quality_set_scope" or "item_policy_scope"',
    });
  }

  const qualitySetRevision = readNullableUuid(
    contentRaw,
    'qualitySetRevisionId',
    '$.payload.content.qualitySetRevisionId',
    issues,
  );
  const specRevision = readNullableUuid(
    contentRaw,
    'specRevisionId',
    '$.payload.content.specRevisionId',
    issues,
  );
  const routeRevision = readNullableUuid(
    contentRaw,
    'routeRevisionId',
    '$.payload.content.routeRevisionId',
    issues,
  );

  const qualitySetMemberIds = readQualitySetMemberIds(contentRaw, issues);

  const scopePolicyRevisionId = requireUuid(
    contentRaw,
    'scopePolicyRevisionId',
    '$.payload.content.scopePolicyRevisionId',
    issues,
  );

  const scope = readScope(contentRaw['scope'], '$.payload.content.scope', issues);

  let authorizedQuantity: Record<string, unknown> | null = null;
  const authorizedQuantityRaw = contentRaw['authorizedQuantity'];
  if (authorizedQuantityRaw !== undefined) {
    if (!isPlainObject(authorizedQuantityRaw)) {
      issues.push({
        path: '$.payload.content.authorizedQuantity',
        message: 'authorizedQuantity must be an object',
      });
    } else {
      authorizedQuantity = { ...authorizedQuantityRaw };
    }
  }

  if (issues.length > issueFloor) {
    return null;
  }
  if (
    lotId === null ||
    itemId === null ||
    siteId === null ||
    legalEntityId === null ||
    sourceBalance === null ||
    basisMode === null ||
    !qualitySetRevision.ok ||
    !specRevision.ok ||
    !routeRevision.ok ||
    qualitySetMemberIds === null ||
    scopePolicyRevisionId === null ||
    !scope.ok ||
    scope.value === null
  ) {
    return null;
  }

  return {
    content: {
      lotId,
      itemId,
      siteId,
      legalEntityId,
      sourceBalance,
      basisMode,
      qualitySetRevisionId: qualitySetRevision.value,
      specRevisionId: specRevision.value,
      routeRevisionId: routeRevision.value,
      qualitySetMemberIds,
      scopePolicyRevisionId,
      scope: scope.value,
      authorizedQuantity,
    },
  };
}

export function validateCreateDraftRequest(raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'request body must be a JSON object' }] };
  }

  const issues: FieldIssue[] = [];
  rejectUnknownKeys(raw, ROOT_KEYS, '$', issues);

  if (raw['schemaVersion'] !== SCHEMA_VERSION) {
    issues.push({
      path: '$.schemaVersion',
      message: `schemaVersion must be "${SCHEMA_VERSION}"`,
    });
  }

  const idempotencyKey = requireBoundedString(
    raw,
    'idempotencyKey',
    '$.idempotencyKey',
    1,
    MAX_IDEMPOTENCY_KEY_LENGTH,
    issues,
  );

  const businessDateRaw = raw['businessDate'];
  let businessDate: string | null = null;
  if (typeof businessDateRaw !== 'string' || !isValidDateString(businessDateRaw)) {
    issues.push({
      path: '$.businessDate',
      message: 'businessDate must be a valid calendar date formatted as YYYY-MM-DD',
    });
  } else {
    businessDate = businessDateRaw;
  }

  const reason = requireBoundedString(raw, 'reason', '$.reason', 1, MAX_REASON_LENGTH, issues);
  const payload = validatePayload(raw['payload'], issues);

  if (issues.length > 0 || idempotencyKey === null || businessDate === null || reason === null || payload === null) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey,
      businessDate,
      reason,
      payload,
    },
  };
}

/* ---------------------------------------------------------- business rules */

export function checkBusinessRules(command: CreateDraftCommand): FieldIssue[] {
  const issues: FieldIssue[] = [];
  const content = command.payload.content;

  if (content.basisMode === 'quality_set_scope') {
    if (content.qualitySetRevisionId === null) {
      issues.push({
        path: '$.payload.content.qualitySetRevisionId',
        message: 'qualitySetRevisionId is required when basisMode=quality_set_scope',
      });
    }
    if (content.qualitySetMemberIds.length === 0) {
      issues.push({
        path: '$.payload.content.qualitySetMemberIds',
        message: 'qualitySetMemberIds must not be empty when basisMode=quality_set_scope',
      });
    }
  } else {
    if (content.qualitySetRevisionId !== null) {
      issues.push({
        path: '$.payload.content.qualitySetRevisionId',
        message: 'qualitySetRevisionId must be null when basisMode=item_policy_scope',
      });
    }
    if (content.qualitySetMemberIds.length > 0) {
      issues.push({
        path: '$.payload.content.qualitySetMemberIds',
        message: 'qualitySetMemberIds must be empty when basisMode=item_policy_scope',
      });
    }
  }

  if (command.businessDate > new Date().toISOString().slice(0, 10)) {
    issues.push({
      path: '$.businessDate',
      message: 'businessDate must not be in the future',
    });
  }

  return issues;
}

/* ------------------------------------------------------------------- repo */

export interface ExemptionBasisDraftRecord {
  draftId: string;
  draftRevisionId: string;
  controlId: string;
  version: string;
  controlVersion: string;
  command: CreateDraftCommand;
  createdAt: string;
  balanceVersionAfter: string | null;
}

export interface IdempotencyRecord {
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface ExemptionBasisRepository {
  findIdempotency(key: string): IdempotencyRecord | null;
  saveIdempotency(key: string, record: IdempotencyRecord): void;
  getBalanceVersion(balanceId: string): string | null;
  saveDraft(record: ExemptionBasisDraftRecord): void;
  findDraft(draftId: string): ExemptionBasisDraftRecord | null;
}

export interface InMemoryRepositoryOptions {
  balances?: Record<string, string>;
}

export class InMemoryExemptionBasisRepository implements ExemptionBasisRepository {
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly drafts = new Map<string, ExemptionBasisDraftRecord>();
  private readonly balances = new Map<string, string>();

  constructor(options: InMemoryRepositoryOptions = {}) {
    for (const [balanceId, version] of Object.entries(options.balances ?? {})) {
      this.balances.set(balanceId, version);
    }
  }

  findIdempotency(key: string): IdempotencyRecord | null {
    return this.idempotency.get(key) ?? null;
  }

  saveIdempotency(key: string, record: IdempotencyRecord): void {
    this.idempotency.set(key, record);
  }

  getBalanceVersion(balanceId: string): string | null {
    return this.balances.get(balanceId) ?? null;
  }

  saveDraft(record: ExemptionBasisDraftRecord): void {
    this.drafts.set(record.draftId, record);
  }

  findDraft(draftId: string): ExemptionBasisDraftRecord | null {
    return this.drafts.get(draftId) ?? null;
  }
}

/* ---------------------------------------------------------------- service */

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalize(entry));
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalize(value[key]);
    }
    return sorted;
  }
  return value;
}

export function fingerprintCommand(command: CreateDraftCommand): string {
  return JSON.stringify(canonicalize(command));
}

export function formatIsoMicros(date: Date): string {
  const iso = date.toISOString();
  const head = iso.slice(0, 19);
  const millis = iso.slice(20, 23);
  return `${head}.${millis}000Z`;
}

function fail(code: ErrorCode, message: string, details: FieldIssue[] = []): CommandOutcome {
  return { ok: false, error: { code, message, details } };
}

export interface CreateDraftDeps {
  repo: ExemptionBasisRepository;
  clock: () => Date;
  newId: () => string;
}

export function executeCreateDraft(command: CreateDraftCommand, deps: CreateDraftDeps): CommandOutcome {
  const fingerprint = fingerprintCommand(command);
  const existing = deps.repo.findIdempotency(command.idempotencyKey);

  if (existing !== null) {
    if (existing.fingerprint !== fingerprint) {
      return fail(
        'IDEMPOTENCY_CONFLICT',
        `idempotencyKey "${command.idempotencyKey}" was already used with a different request payload`,
        [{ path: '$.idempotencyKey', message: 'idempotencyKey already bound to a different request' }],
      );
    }
    return {
      ok: true,
      value: {
        status: 'completed',
        receipt: { ...existing.response.receipt, replayed: true },
        result: { ...existing.response.result },
      },
    };
  }

  const { sourceBalance } = command.payload.content;
  const committedBalanceVersion = deps.repo.getBalanceVersion(sourceBalance.id);
  if (committedBalanceVersion !== null && committedBalanceVersion !== sourceBalance.expectedVersion) {
    return fail(
      'VERSION_CONFLICT',
      `source balance ${sourceBalance.id} is at version ${committedBalanceVersion}, expected ${sourceBalance.expectedVersion}`,
      [
        {
          path: '$.payload.content.sourceBalance.expectedVersion',
          message: `stale expectedVersion; current committed version is ${committedBalanceVersion}`,
        },
      ],
    );
  }

  const draftId = deps.newId();
  const draftRevisionId = deps.newId();
  const controlId = deps.newId();
  const receiptId = deps.newId();
  const completedAt = formatIsoMicros(deps.clock());
  const draftVersion = '1';
  const controlVersion = '1';

  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: command.idempotencyKey,
      completedAt,
      resultKind: RESULT_KIND,
      replayed: false,
      affectedObjects: [
        {
          objectType: 'domain_draft',
          objectId: draftId,
          revisionRef: { kind: 'cas', committedVersion: draftVersion },
        },
        {
          objectType: 'quality_exemption_basis_control',
          objectId: controlId,
          revisionRef: { kind: 'cas', committedVersion: controlVersion },
        },
      ],
    },
    result: { draftId, draftRevisionId, version: draftVersion },
  };

  deps.repo.saveDraft({
    draftId,
    draftRevisionId,
    controlId,
    version: draftVersion,
    controlVersion,
    command,
    createdAt: completedAt,
    balanceVersionAfter: committedBalanceVersion,
  });
  deps.repo.saveIdempotency(command.idempotencyKey, { fingerprint, response });

  return { ok: true, value: response };
}

/* ---------------------------------------------------------------- handler */

export type CreateDraftHandler = (raw: unknown) => Promise<CommandOutcome>;

export interface CreateDraftHandlerOptions {
  repo?: ExemptionBasisRepository;
  clock?: () => Date;
  newId?: () => string;
}

export function createCreateDraftHandler(options: CreateDraftHandlerOptions = {}): CreateDraftHandler {
  const deps: CreateDraftDeps = {
    repo: options.repo ?? new InMemoryExemptionBasisRepository(),
    clock: options.clock ?? (() => new Date()),
    newId: options.newId ?? (() => randomUUID()),
  };

  return async function handle(raw: unknown): Promise<CommandOutcome> {
    try {
      const validation = validateCreateDraftRequest(raw);
      if (!validation.ok) {
        return fail('VALIDATION_ERROR', 'request failed schema validation', validation.issues);
      }

      const ruleIssues = checkBusinessRules(validation.value);
      if (ruleIssues.length > 0) {
        return fail(
          'BUSINESS_RULE_VIOLATION',
          'request violates exemption basis draft business rules',
          ruleIssues,
        );
      }

      return executeCreateDraft(validation.value, deps);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      return fail('INTERNAL_ERROR', `failed to create exemption basis draft: ${message}`);
    }
  };
}

export const handleCreateDraft: CreateDraftHandler = createCreateDraftHandler();
