import { createHash } from 'node:crypto';

export const commandCode = 'quality.publishDraftPlan' as const;

export type CommandErrorCode =
  | 'INVALID_REQUEST'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'IDEMPOTENCY_CONFLICT'
  | 'DEPENDENCY_SNAPSHOT_MISMATCH'
  | 'EFFECTIVE_AT_INVALID'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_ALREADY_PUBLISHED'
  | 'VERSION_CONFLICT'
  | 'APPROVAL_NOT_VERIFIED'
  | 'DEPENDENCY_SNAPSHOT_NOT_FOUND'
  | 'VALIDATION_REPORT_NOT_FOUND'
  | 'VALIDATION_REPORT_MISMATCH'
  | 'VALIDATION_FAILED'
  | 'SCOPE_POLICY_NOT_FOUND'
  | 'CONTENT_DIGEST_MISMATCH';

export interface CommandError {
  readonly code: CommandErrorCode;
  readonly message: string;
  readonly httpStatus: number;
}

export type CommandResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: CommandError };

export interface PublishDraftPlanDraftRef {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface PublishDraftPlanPayload {
  readonly draft: PublishDraftPlanDraftRef;
  readonly contentDigest: string;
  readonly dependencySnapshotId: string;
  readonly validationReportId: string;
  readonly scopePolicyRevisionId: string;
  readonly effectiveAt: string;
}

export interface PublishDraftPlanRequest {
  readonly schemaVersion: 'u21-core.1';
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef: string;
  readonly dependencySnapshotId: string;
  readonly payload: PublishDraftPlanPayload;
}

export interface PublishDraftPlanAffectedObject {
  readonly objectType: string;
  readonly objectId: string;
  readonly version: number;
}

export interface PublishDraftPlanReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof commandCode;
  readonly idempotencyKey: string;
  readonly resultKind: 'published';
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: PublishDraftPlanAffectedObject[];
}

export interface PublishDraftPlanResult {
  readonly qualityPlanRevisionId: string;
  readonly sourceDraftId: string;
}

export interface PublishDraftPlanResponse {
  readonly status: 'completed';
  readonly receipt: PublishDraftPlanReceipt;
  readonly result: PublishDraftPlanResult;
}

export interface QualityPlanDraft {
  readonly id: string;
  readonly version: number;
  readonly status: 'draft' | 'published';
  readonly contentDigest: string;
  readonly scopePolicyRevisionId: string;
  readonly validationReportId: string;
}

export interface ValidationReport {
  readonly id: string;
  readonly draftId: string;
  readonly contentDigest: string;
  readonly status: 'passed' | 'failed';
}

export interface ScopePolicyRevision {
  readonly id: string;
  readonly active: boolean;
}

export interface DependencySnapshot {
  readonly id: string;
  readonly draftId: string;
}

export interface ApprovalDecision {
  readonly id: string;
  readonly draftId: string;
  readonly approved: boolean;
}

export interface StoredCommandReceipt {
  readonly fingerprint: string;
  readonly response: PublishDraftPlanResponse;
}

export interface QualityPublishRepo {
  getDraft(id: string): Promise<QualityPlanDraft | undefined>;
  saveDraft(draft: QualityPlanDraft): Promise<void>;
  getValidationReport(id: string): Promise<ValidationReport | undefined>;
  getScopePolicyRevision(id: string): Promise<ScopePolicyRevision | undefined>;
  getDependencySnapshot(id: string): Promise<DependencySnapshot | undefined>;
  getApproval(id: string): Promise<ApprovalDecision | undefined>;
  getIdempotency(key: string): Promise<StoredCommandReceipt | undefined>;
  saveIdempotency(key: string, record: StoredCommandReceipt): Promise<void>;
}

export class InMemoryQualityPublishRepo implements QualityPublishRepo {
  private readonly drafts = new Map<string, QualityPlanDraft>();
  private readonly validationReports = new Map<string, ValidationReport>();
  private readonly scopePolicies = new Map<string, ScopePolicyRevision>();
  private readonly dependencySnapshots = new Map<string, DependencySnapshot>();
  private readonly approvals = new Map<string, ApprovalDecision>();
  private readonly receipts = new Map<string, StoredCommandReceipt>();

  putDraft(draft: QualityPlanDraft): void {
    this.drafts.set(draft.id, draft);
  }

  putValidationReport(report: ValidationReport): void {
    this.validationReports.set(report.id, report);
  }

  putScopePolicyRevision(policy: ScopePolicyRevision): void {
    this.scopePolicies.set(policy.id, policy);
  }

  putDependencySnapshot(snapshot: DependencySnapshot): void {
    this.dependencySnapshots.set(snapshot.id, snapshot);
  }

  putApproval(approval: ApprovalDecision): void {
    this.approvals.set(approval.id, approval);
  }

  async getDraft(id: string): Promise<QualityPlanDraft | undefined> {
    return this.drafts.get(id);
  }

  async saveDraft(draft: QualityPlanDraft): Promise<void> {
    this.drafts.set(draft.id, draft);
  }

  async getValidationReport(id: string): Promise<ValidationReport | undefined> {
    return this.validationReports.get(id);
  }

  async getScopePolicyRevision(id: string): Promise<ScopePolicyRevision | undefined> {
    return this.scopePolicies.get(id);
  }

  async getDependencySnapshot(id: string): Promise<DependencySnapshot | undefined> {
    return this.dependencySnapshots.get(id);
  }

  async getApproval(id: string): Promise<ApprovalDecision | undefined> {
    return this.approvals.get(id);
  }

  async getIdempotency(key: string): Promise<StoredCommandReceipt | undefined> {
    return this.receipts.get(key);
  }

  async saveIdempotency(key: string, record: StoredCommandReceipt): Promise<void> {
    this.receipts.set(key, record);
  }
}

export interface PublishDraftPlanDeps {
  readonly repo: QualityPublishRepo;
  readonly now?: () => Date;
}

class RequestValidationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = 'RequestValidationError';
    this.field = field;
  }
}

class SchemaVersionError extends Error {
  constructor() {
    super('unsupported schemaVersion');
    this.name = 'SchemaVersionError';
  }
}

function fail(field: string, message: string): never {
  throw new RequestValidationError(field, message);
}

function errorResult(code: CommandErrorCode, message: string, httpStatus: number): CommandResult<never> {
  return { ok: false, error: { code, message, httpStatus } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    fail(field, 'must be an object');
  }
  return value;
}

function assertNoExtraKeys(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(field, `unexpected property ${key}`);
    }
  }
}

function requireString(value: unknown, field: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    fail(field, 'must be a string');
  }
  if (value.length < minLength || value.length > maxLength) {
    fail(field, `length must be between ${minLength} and ${maxLength}`);
  }
  return value;
}

function requireInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(field, 'must be an integer');
  }
  if (value < 1) {
    fail(field, 'must be greater than or equal to 1');
  }
  return value;
}

function requireUuid(value: unknown, field: string): string {
  const text = requireString(value, field, 36, 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text)) {
    fail(field, 'must be a UUID');
  }
  return text;
}

function requireBusinessDate(value: unknown, field: string): string {
  const text = requireString(value, field, 10, 10);
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(text);
  if (match === null) {
    fail(field, 'must be a date in YYYY-MM-DD format');
  }
  const year = Number.parseInt(match[1] ?? '', 10);
  const month = Number.parseInt(match[2] ?? '', 10);
  const day = Number.parseInt(match[3] ?? '', 10);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    fail(field, 'must be a real calendar date');
  }
  return text;
}

function requireDateTime(value: unknown, field: string): string {
  const text = requireString(value, field, 20, 64);
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.][0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(text)) {
    fail(field, 'must be an RFC 3339 date-time with timezone');
  }
  if (Number.isNaN(Date.parse(text))) {
    fail(field, 'must be a valid date-time');
  }
  return text;
}

function parseRequest(raw: unknown): PublishDraftPlanRequest {
  const root = requireObject(raw, 'request');
  assertNoExtraKeys(
    root,
    ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'approvalRef', 'dependencySnapshotId', 'payload'],
    'request',
  );

  if (root.schemaVersion !== 'u21-core.1') {
    throw new SchemaVersionError();
  }

  const idempotencyKey = requireString(root.idempotencyKey, 'idempotencyKey', 1, 128);
  const businessDate = requireBusinessDate(root.businessDate, 'businessDate');
  const reason = requireString(root.reason, 'reason', 1, 2000);
  const approvalRef = requireUuid(root.approvalRef, 'approvalRef');
  const dependencySnapshotId = requireUuid(root.dependencySnapshotId, 'dependencySnapshotId');

  const payloadValue = requireObject(root.payload, 'payload');
  assertNoExtraKeys(
    payloadValue,
    ['draft', 'contentDigest', 'dependencySnapshotId', 'validationReportId', 'scopePolicyRevisionId', 'effectiveAt'],
    'payload',
  );

  const draftValue = requireObject(payloadValue.draft, 'payload.draft');
  assertNoExtraKeys(draftValue, ['id', 'expectedVersion'], 'payload.draft');
  const draftId = requireUuid(draftValue.id, 'payload.draft.id');
  const expectedVersion = requireInteger(draftValue.expectedVersion, 'payload.draft.expectedVersion');

  const contentDigest = requireString(payloadValue.contentDigest, 'payload.contentDigest', 64, 64);
  if (!/^[0-9a-f]{64}$/.test(contentDigest)) {
    fail('payload.contentDigest', 'must be 64 lowercase hexadecimal characters');
  }

  const payloadDependencySnapshotId = requireUuid(payloadValue.dependencySnapshotId, 'payload.dependencySnapshotId');
  const validationReportId = requireUuid(payloadValue.validationReportId, 'payload.validationReportId');
  const scopePolicyRevisionId = requireUuid(payloadValue.scopePolicyRevisionId, 'payload.scopePolicyRevisionId');
  const effectiveAt = requireDateTime(payloadValue.effectiveAt, 'payload.effectiveAt');

  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey,
    businessDate,
    reason,
    approvalRef,
    dependencySnapshotId,
    payload: {
      draft: { id: draftId, expectedVersion },
      contentDigest,
      dependencySnapshotId: payloadDependencySnapshotId,
      validationReportId,
      scopePolicyRevisionId,
      effectiveAt,
    },
  };
}

function fingerprintOf(request: PublishDraftPlanRequest): string {
  const canonical = JSON.stringify({
    schemaVersion: request.schemaVersion,
    idempotencyKey: request.idempotencyKey,
    businessDate: request.businessDate,
    reason: request.reason,
    approvalRef: request.approvalRef,
    dependencySnapshotId: request.dependencySnapshotId,
    payload: {
      draft: {
        id: request.payload.draft.id,
        expectedVersion: request.payload.draft.expectedVersion,
      },
      contentDigest: request.payload.contentDigest,
      dependencySnapshotId: request.payload.dependencySnapshotId,
      validationReportId: request.payload.validationReportId,
      scopePolicyRevisionId: request.payload.scopePolicyRevisionId,
      effectiveAt: request.payload.effectiveAt,
    },
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function deterministicUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  const chars = hex.slice(0, 32).split('');
  chars[12] = '5';
  const variantNibble = Number.parseInt(chars[16] ?? '0', 16);
  chars[16] = ((variantNibble & 0x3) | 0x8).toString(16);
  return [
    chars.slice(0, 8).join(''),
    chars.slice(8, 12).join(''),
    chars.slice(12, 16).join(''),
    chars.slice(16, 20).join(''),
    chars.slice(20, 32).join(''),
  ].join('-');
}

export async function handlePublishDraftPlan(
  raw: unknown,
  deps: PublishDraftPlanDeps,
): Promise<CommandResult<PublishDraftPlanResponse>> {
  let request: PublishDraftPlanRequest;
  try {
    request = parseRequest(raw);
  } catch (error) {
    if (error instanceof SchemaVersionError) {
      return errorResult('UNSUPPORTED_SCHEMA_VERSION', 'schemaVersion must be u21-core.1', 400);
    }
    if (error instanceof RequestValidationError) {
      return errorResult('INVALID_REQUEST', error.message, 400);
    }
    throw error;
  }

  if (request.dependencySnapshotId !== request.payload.dependencySnapshotId) {
    return errorResult(
      'DEPENDENCY_SNAPSHOT_MISMATCH',
      'top-level dependencySnapshotId must equal payload.dependencySnapshotId',
      400,
    );
  }

  if (request.payload.effectiveAt.slice(0, 10) < request.businessDate) {
    return errorResult('EFFECTIVE_AT_INVALID', 'effectiveAt must not precede businessDate', 400);
  }

  const existing = await deps.repo.getIdempotency(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprintOf(request)) {
      return errorResult(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey was already used with a different request',
        409,
      );
    }
    return {
      ok: true,
      value: {
        ...existing.response,
        receipt: { ...existing.response.receipt, replayed: true },
      },
    };
  }

  const draft = await deps.repo.getDraft(request.payload.draft.id);
  if (draft === undefined) {
    return errorResult('DRAFT_NOT_FOUND', `draft ${request.payload.draft.id} was not found`, 404);
  }

  if (draft.status === 'published') {
    return errorResult('DRAFT_ALREADY_PUBLISHED', `draft ${draft.id} is already published`, 409);
  }

  if (draft.version !== request.payload.draft.expectedVersion) {
    return errorResult(
      'VERSION_CONFLICT',
      `expected draft version ${request.payload.draft.expectedVersion} but found ${draft.version}`,
      409,
    );
  }

  const approval = await deps.repo.getApproval(request.approvalRef);
  if (approval === undefined || !approval.approved || approval.draftId !== draft.id) {
    return errorResult(
      'APPROVAL_NOT_VERIFIED',
      'approvalRef is not a verified approval for this draft',
      403,
    );
  }

  const dependencySnapshot = await deps.repo.getDependencySnapshot(request.payload.dependencySnapshotId);
  if (dependencySnapshot === undefined || dependencySnapshot.draftId !== draft.id) {
    return errorResult(
      'DEPENDENCY_SNAPSHOT_NOT_FOUND',
      'dependency snapshot was not found for this draft',
      409,
    );
  }

  if (draft.contentDigest !== request.payload.contentDigest) {
    return errorResult('CONTENT_DIGEST_MISMATCH', 'contentDigest does not match the stored draft', 409);
  }

  const validationReport = await deps.repo.getValidationReport(request.payload.validationReportId);
  if (validationReport === undefined || validationReport.draftId !== draft.id) {
    return errorResult(
      'VALIDATION_REPORT_NOT_FOUND',
      'validation report was not found for this draft',
      409,
    );
  }

  if (validationReport.contentDigest !== request.payload.contentDigest) {
    return errorResult(
      'VALIDATION_REPORT_MISMATCH',
      'validation report does not cover the submitted contentDigest',
      409,
    );
  }

  if (validationReport.status !== 'passed') {
    return errorResult('VALIDATION_FAILED', 'validation report is not in passed state', 422);
  }

  const scopePolicy = await deps.repo.getScopePolicyRevision(request.payload.scopePolicyRevisionId);
  if (scopePolicy === undefined || !scopePolicy.active || scopePolicy.id !== draft.scopePolicyRevisionId) {
    return errorResult('SCOPE_POLICY_NOT_FOUND', 'scope policy revision is not active for this draft', 409);
  }

  const nextVersion = draft.version + 1;
  const qualityPlanRevisionId = deterministicUuid(
    `quality.publishDraftPlan:revision:${draft.id}:${nextVersion}`,
  );
  const receiptId = deterministicUuid(`quality.publishDraftPlan:receipt:${request.idempotencyKey}`);
  const completedAt = (deps.now ?? (() => new Date()))().toISOString();

  const response: PublishDraftPlanResponse = {
    status: 'completed',
    receipt: {
      receiptId,
      commandCode,
      idempotencyKey: request.idempotencyKey,
      resultKind: 'published',
      completedAt,
      replayed: false,
      affectedObjects: [
        { objectType: 'qualityPlanRevision', objectId: qualityPlanRevisionId, version: 1 },
        { objectType: 'qualityPlanDraft', objectId: draft.id, version: nextVersion },
      ],
    },
    result: {
      qualityPlanRevisionId,
      sourceDraftId: draft.id,
    },
  };

  await deps.repo.saveDraft({ ...draft, version: nextVersion, status: 'published' });
  await deps.repo.saveIdempotency(request.idempotencyKey, {
    fingerprint: fingerprintOf(request),
    response,
  });

  return { ok: true, value: response };
}
