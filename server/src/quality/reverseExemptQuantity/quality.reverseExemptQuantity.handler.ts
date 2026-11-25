/**
 * quality.reverseExemptQuantity
 *
 * Reverses a previously consumed quality-exemption quantity.
 *
 * Layering (all inside this file, per task card allowance):
 *   - handler: parse/validate the frozen request contract, then orchestrate.
 *   - service: idempotency + business rules + response assembly.
 *   - repo   : data access (in-memory implementation used by tests/contract checks).
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'quality.reverseExemptQuantity' as const;
export const SCHEMA_VERSION = 'u21-exemption-candidate.1' as const;
export const RESULT_KIND = 'exemption_quantity_reversed' as const;

export const ErrorCodes = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  CONTROL_NOT_FOUND: 'CONTROL_NOT_FOUND',
  APPROVAL_BINDING_NOT_FOUND: 'APPROVAL_BINDING_NOT_FOUND',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  QUANTITY_EXCEEDS_EXEMPTED: 'QUANTITY_EXCEEDS_EXEMPTED',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export class ReverseExemptQuantityError extends Error {
  public readonly code: ErrorCode;
  public readonly status: number;
  public readonly details: Record<string, unknown>;

  public constructor(
    code: ErrorCode,
    message: string,
    status: number,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ReverseExemptQuantityError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function isReverseExemptQuantityError(error: unknown): error is ReverseExemptQuantityError {
  return error instanceof ReverseExemptQuantityError;
}

/* ------------------------------------------------------------------ */
/* Response contract types (mirror of the frozen response schema)      */
/* ------------------------------------------------------------------ */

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

export interface ReverseExemptQuantityReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: typeof RESULT_KIND;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface ReverseExemptQuantityResult {
  basisRevisionId: string;
  basisUseId: string;
  useReversalId: string;
  releaseId?: string;
  releaseReversalId?: string;
  resolutionId: string;
  control: { basisRevisionId: string; controlId: string; version: string };
}

export interface ReverseExemptQuantityResponse {
  status: 'completed';
  receipt: ReverseExemptQuantityReceipt;
  result: ReverseExemptQuantityResult;
}

/* ------------------------------------------------------------------ */
/* Request contract types (mirror of the frozen request schema)        */
/* ------------------------------------------------------------------ */

export interface VersionedRef {
  id: string;
  expectedVersion: string;
}

export interface ReverseExemptQuantityPayload {
  basisRevisionId: string;
  basisUseId: string;
  releaseId?: string;
  control: VersionedRef;
  quantity: { value: string; uomId: string };
  approval: {
    approvalBinding: VersionedRef;
    dependencySnapshotId: string;
    validationReportId: string;
  };
  impact?: Record<string, unknown>;
}

export interface ReverseExemptQuantityRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: ReverseExemptQuantityPayload;
}

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BIGINT_STRING_RE = /^[1-9][0-9]{0,18}$/;
const BIGINT_MAX = 9223372036854775807n;
const QUANTITY_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const ZERO_QUANTITY_RE = /^0(?:\.0+)?$/;

const ROOT_KEYS: readonly string[] = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'];
const PAYLOAD_KEYS: readonly string[] = [
  'basisRevisionId',
  'basisUseId',
  'releaseId',
  'control',
  'quantity',
  'approval',
  'impact',
];
const CONTROL_KEYS: readonly string[] = ['id', 'expectedVersion'];
const QUANTITY_KEYS: readonly string[] = ['value', 'uomId'];
const APPROVAL_KEYS: readonly string[] = ['approvalBinding', 'dependencySnapshotId', 'validationReportId'];

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validationError(path: string, message: string): ReverseExemptQuantityError {
  return new ReverseExemptQuantityError(
    ErrorCodes.VALIDATION_FAILED,
    `invalid request: ${path} ${message}`,
    400,
    { path, message },
  );
}

function assertKnownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw validationError(`${path}.${key}`, 'is not an allowed property');
    }
  }
}

function readString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
): string {
  const value = obj[key];
  if (value === undefined) throw validationError(path, 'is required');
  if (typeof value !== 'string') throw validationError(path, 'must be a string');
  if (value.length < minLength) throw validationError(path, `must have at least ${minLength} character(s)`);
  if (value.length > maxLength) throw validationError(path, `must have at most ${maxLength} character(s)`);
  return value;
}

function readUuid(obj: Record<string, unknown>, key: string, path: string): string {
  const value = obj[key];
  if (value === undefined) throw validationError(path, 'is required');
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw validationError(path, 'must be a UUID string');
  return value;
}

function readOptionalUuid(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw validationError(path, 'must be a UUID string');
  return value;
}

function readBigintString(obj: Record<string, unknown>, key: string, path: string): string {
  const value = obj[key];
  if (value === undefined) throw validationError(path, 'is required');
  if (typeof value !== 'string') throw validationError(path, 'must be a decimal string (never a JS number)');
  if (!BIGINT_STRING_RE.test(value)) throw validationError(path, 'must match ^[1-9][0-9]{0,18}$');
  if (BigInt(value) > BIGINT_MAX) throw validationError(path, `must not exceed ${BIGINT_MAX.toString()}`);
  return value;
}

function readQuantityValue(obj: Record<string, unknown>, key: string, path: string): string {
  const value = readString(obj, key, path, 1, 21);
  if (!QUANTITY_RE.test(value)) {
    throw validationError(path, 'must be a non-negative decimal with at most 6 fraction digits');
  }
  if (ZERO_QUANTITY_RE.test(value)) throw validationError(path, 'must be greater than zero');
  return value;
}

export function isIsoDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day
  );
}

/**
 * Handler-layer input validation. Throws `VALIDATION_FAILED` (HTTP 400) with an
 * explicit `path` so callers get an actionable error envelope.
 */
export function parseReverseExemptQuantityRequest(raw: unknown): ReverseExemptQuantityRequest {
  if (!isPlainObject(raw)) throw validationError('$', 'must be an object');
  assertKnownKeys(raw, ROOT_KEYS, '$');

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw validationError('$.schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = readString(raw, 'idempotencyKey', '$.idempotencyKey', 1, 128);
  const businessDate = readString(raw, 'businessDate', '$.businessDate', 1, 64);
  if (!isIsoDate(businessDate)) {
    throw validationError('$.businessDate', 'must be a valid calendar date formatted YYYY-MM-DD');
  }
  const reason = readString(raw, 'reason', '$.reason', 1, 2000);

  const payloadRaw = raw.payload;
  if (!isPlainObject(payloadRaw)) throw validationError('$.payload', 'must be an object');
  assertKnownKeys(payloadRaw, PAYLOAD_KEYS, '$.payload');

  const basisRevisionId = readUuid(payloadRaw, 'basisRevisionId', '$.payload.basisRevisionId');
  const basisUseId = readUuid(payloadRaw, 'basisUseId', '$.payload.basisUseId');
  const releaseId = readOptionalUuid(payloadRaw, 'releaseId', '$.payload.releaseId');

  const controlRaw = payloadRaw.control;
  if (!isPlainObject(controlRaw)) throw validationError('$.payload.control', 'must be an object');
  assertKnownKeys(controlRaw, CONTROL_KEYS, '$.payload.control');
  const control: VersionedRef = {
    id: readUuid(controlRaw, 'id', '$.payload.control.id'),
    expectedVersion: readBigintString(controlRaw, 'expectedVersion', '$.payload.control.expectedVersion'),
  };

  const quantityRaw = payloadRaw.quantity;
  if (!isPlainObject(quantityRaw)) throw validationError('$.payload.quantity', 'must be an object');
  assertKnownKeys(quantityRaw, QUANTITY_KEYS, '$.payload.quantity');
  const quantity = {
    value: readQuantityValue(quantityRaw, 'value', '$.payload.quantity.value'),
    uomId: readUuid(quantityRaw, 'uomId', '$.payload.quantity.uomId'),
  };

  const approvalRaw = payloadRaw.approval;
  if (!isPlainObject(approvalRaw)) throw validationError('$.payload.approval', 'must be an object');
  assertKnownKeys(approvalRaw, APPROVAL_KEYS, '$.payload.approval');

  const bindingRaw = approvalRaw.approvalBinding;
  if (!isPlainObject(bindingRaw)) {
    throw validationError('$.payload.approval.approvalBinding', 'must be an object');
  }
  const approvalBinding: VersionedRef = {
    id: readUuid(bindingRaw, 'id', '$.payload.approval.approvalBinding.id'),
    expectedVersion: readBigintString(
      bindingRaw,
      'expectedVersion',
      '$.payload.approval.approvalBinding.expectedVersion',
    ),
  };

  let impact: Record<string, unknown> | undefined;
  if (payloadRaw.impact !== undefined) {
    if (!isPlainObject(payloadRaw.impact)) throw validationError('$.payload.impact', 'must be an object');
    impact = payloadRaw.impact;
  }

  const payload: ReverseExemptQuantityPayload = {
    basisRevisionId,
    basisUseId,
    control,
    quantity,
    approval: {
      approvalBinding,
      dependencySnapshotId: readUuid(
        approvalRaw,
        'dependencySnapshotId',
        '$.payload.approval.dependencySnapshotId',
      ),
      validationReportId: readUuid(
        approvalRaw,
        'validationReportId',
        '$.payload.approval.validationReportId',
      ),
    },
  };
  if (releaseId !== undefined) payload.releaseId = releaseId;
  if (impact !== undefined) payload.impact = impact;

  return { schemaVersion: SCHEMA_VERSION, idempotencyKey, businessDate, reason, payload };
}

/* ------------------------------------------------------------------ */
/* Decimal helpers (money/quantity are decimal strings, never numbers) */
/* ------------------------------------------------------------------ */

const MICRO = 1_000_000n;

export function toMicroUnits(value: string): bigint {
  const [intPart = '0', fracPart = ''] = value.split('.');
  const fraction = `${fracPart}000000`.slice(0, 6);
  return BigInt(intPart) * MICRO + BigInt(fraction);
}

export function fromMicroUnits(value: bigint): string {
  const intPart = value / MICRO;
  const fracPart = value % MICRO;
  if (fracPart === 0n) return intPart.toString();
  const fraction = fracPart.toString().padStart(6, '0').replace(/0+$/, '');
  return `${intPart.toString()}.${fraction}`;
}

/* ------------------------------------------------------------------ */
/* Repo layer                                                          */
/* ------------------------------------------------------------------ */

export interface ControlRecord {
  readonly id: string;
  readonly basisRevisionId: string;
  readonly basisUseId: string;
  readonly releaseId: string | null;
  readonly version: bigint;
  readonly exemptedQuantityMicro: bigint;
}

export interface ApprovalBindingRecord {
  readonly id: string;
  readonly version: bigint;
}

export interface IdempotencyRecord {
  readonly key: string;
  readonly fingerprint: string;
  readonly response: ReverseExemptQuantityResponse;
}

export interface ReversalArtifacts {
  readonly useReversalId: string;
  readonly releaseReversalId: string | null;
  readonly resolutionId: string;
  readonly inventoryBalanceId: string;
  readonly inventoryDimensionBalanceId: string;
  readonly inventoryAvailabilityStateId: string;
}

export interface CommitReversalInput {
  readonly controlId: string;
  readonly expectedControlVersion: bigint;
  readonly approvalBindingId: string;
  readonly expectedApprovalBindingVersion: bigint;
  readonly quantityMicro: bigint;
  readonly artifacts: ReversalArtifacts;
}

export interface CommitReversalOutput {
  readonly controlVersion: bigint;
  readonly approvalBindingVersion: bigint;
  readonly inventoryBalanceVersion: bigint;
  readonly inventoryDimensionBalanceVersion: bigint;
  readonly inventoryAvailabilityStateVersion: bigint;
}

export interface ReverseExemptQuantityRepo {
  findIdempotencyRecord(key: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotencyRecord(record: IdempotencyRecord): Promise<void>;
  commitReversal(input: CommitReversalInput): Promise<CommitReversalOutput>;
}

export class InMemoryReverseExemptQuantityRepo implements ReverseExemptQuantityRepo {
  private readonly controls = new Map<string, ControlRecord>();
  private readonly approvalBindings = new Map<string, ApprovalBindingRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly inventoryVersions = new Map<string, bigint>();

  public seedControl(record: ControlRecord): void {
    this.controls.set(record.id, record);
  }

  public seedApprovalBinding(record: ApprovalBindingRecord): void {
    this.approvalBindings.set(record.id, record);
  }

  public peekControl(id: string): ControlRecord | undefined {
    return this.controls.get(id);
  }

  public peekApprovalBinding(id: string): ApprovalBindingRecord | undefined {
    return this.approvalBindings.get(id);
  }

  public async findIdempotencyRecord(key: string): Promise<IdempotencyRecord | undefined> {
    return this.idempotency.get(key);
  }

  public async saveIdempotencyRecord(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.key, record);
  }

  public async commitReversal(input: CommitReversalInput): Promise<CommitReversalOutput> {
    const control = this.controls.get(input.controlId);
    if (control === undefined) {
      throw new ReverseExemptQuantityError(
        ErrorCodes.CONTROL_NOT_FOUND,
        `quality exemption basis control ${input.controlId} was not found`,
        404,
        { controlId: input.controlId },
      );
    }
    if (control.version !== input.expectedControlVersion) {
      throw new ReverseExemptQuantityError(
        ErrorCodes.VERSION_CONFLICT,
        `quality exemption basis control ${input.controlId} is at version ${control.version.toString()}, expected ${input.expectedControlVersion.toString()}`,
        409,
        {
          controlId: input.controlId,
          expectedVersion: input.expectedControlVersion.toString(),
          actualVersion: control.version.toString(),
        },
      );
    }

    const binding = this.approvalBindings.get(input.approvalBindingId);
    if (binding === undefined) {
      throw new ReverseExemptQuantityError(
        ErrorCodes.APPROVAL_BINDING_NOT_FOUND,
        `approval command binding ${input.approvalBindingId} was not found`,
        404,
        { approvalBindingId: input.approvalBindingId },
      );
    }
    if (binding.version !== input.expectedApprovalBindingVersion) {
      throw new ReverseExemptQuantityError(
        ErrorCodes.VERSION_CONFLICT,
        `approval command binding ${input.approvalBindingId} is at version ${binding.version.toString()}, expected ${input.expectedApprovalBindingVersion.toString()}`,
        409,
        {
          approvalBindingId: input.approvalBindingId,
          expectedVersion: input.expectedApprovalBindingVersion.toString(),
          actualVersion: binding.version.toString(),
        },
      );
    }

    if (control.exemptedQuantityMicro < input.quantityMicro) {
      throw new ReverseExemptQuantityError(
        ErrorCodes.QUANTITY_EXCEEDS_EXEMPTED,
        `reversal quantity ${fromMicroUnits(input.quantityMicro)} exceeds the remaining exempted quantity ${fromMicroUnits(control.exemptedQuantityMicro)}`,
        409,
        {
          controlId: input.controlId,
          requested: fromMicroUnits(input.quantityMicro),
          remaining: fromMicroUnits(control.exemptedQuantityMicro),
        },
      );
    }

    const nextControlVersion = control.version + 1n;
    const nextBindingVersion = binding.version + 1n;

    this.controls.set(control.id, {
      ...control,
      version: nextControlVersion,
      exemptedQuantityMicro: control.exemptedQuantityMicro - input.quantityMicro,
    });
    this.approvalBindings.set(binding.id, { ...binding, version: nextBindingVersion });

    return {
      controlVersion: nextControlVersion,
      approvalBindingVersion: nextBindingVersion,
      inventoryBalanceVersion: this.bumpInventory(input.artifacts.inventoryBalanceId),
      inventoryDimensionBalanceVersion: this.bumpInventory(
        input.artifacts.inventoryDimensionBalanceId,
      ),
      inventoryAvailabilityStateVersion: this.bumpInventory(
        input.artifacts.inventoryAvailabilityStateId,
      ),
    };
  }

  private bumpInventory(objectId: string): bigint {
    const next = (this.inventoryVersions.get(objectId) ?? 0n) + 1n;
    this.inventoryVersions.set(objectId, next);
    return next;
  }
}

/* ------------------------------------------------------------------ */
/* Service layer                                                       */
/* ------------------------------------------------------------------ */

export interface ReverseExemptQuantityDeps {
  readonly repo: ReverseExemptQuantityRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (type === 'object') {
    const record = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stableStringify(item)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(String(value)) ?? 'null';
}

export function fingerprintRequest(request: ReverseExemptQuantityRequest): string {
  return createHash('sha256').update(stableStringify(request)).digest('hex');
}

export function formatCompletedAt(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, 19)}.${iso.slice(20, 23)}000Z`;
}

function casObject(objectType: AffectedObjectType, objectId: string, version: bigint): AffectedObject {
  return { objectType, objectId, revisionRef: { kind: 'cas', committedVersion: version.toString() } };
}

function buildAffectedObjects(
  request: ReverseExemptQuantityRequest,
  artifacts: ReversalArtifacts,
  commit: CommitReversalOutput,
): AffectedObject[] {
  return [
    casObject('domain_draft', request.payload.basisRevisionId, commit.controlVersion),
    casObject('quality_exemption_basis_control', request.payload.control.id, commit.controlVersion),
    casObject(
      'approval_command_binding',
      request.payload.approval.approvalBinding.id,
      commit.approvalBindingVersion,
    ),
    casObject('inventory_balance', artifacts.inventoryBalanceId, commit.inventoryBalanceVersion),
    casObject(
      'inventory_dimension_balance',
      artifacts.inventoryDimensionBalanceId,
      commit.inventoryDimensionBalanceVersion,
    ),
    casObject(
      'inventory_dimension_availability_state',
      artifacts.inventoryAvailabilityStateId,
      commit.inventoryAvailabilityStateVersion,
    ),
  ];
}

function replayResponse(stored: ReverseExemptQuantityResponse): ReverseExemptQuantityResponse {
  const result: ReverseExemptQuantityResult = {
    basisRevisionId: stored.result.basisRevisionId,
    basisUseId: stored.result.basisUseId,
    useReversalId: stored.result.useReversalId,
    resolutionId: stored.result.resolutionId,
    control: { ...stored.result.control },
  };
  if (stored.result.releaseId !== undefined) result.releaseId = stored.result.releaseId;
  if (stored.result.releaseReversalId !== undefined) {
    result.releaseReversalId = stored.result.releaseReversalId;
  }

  return {
    status: 'completed',
    receipt: {
      receiptId: stored.receipt.receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: stored.receipt.idempotencyKey,
      completedAt: stored.receipt.completedAt,
      resultKind: RESULT_KIND,
      replayed: true,
      affectedObjects: stored.receipt.affectedObjects.map((item) => ({
        objectType: item.objectType,
        objectId: item.objectId,
        revisionRef: { kind: 'cas', committedVersion: item.revisionRef.committedVersion },
      })),
    },
    result,
  };
}

/**
 * Business entry point: idempotency guard -> CAS commit -> receipt.
 * `request` must already be validated by `parseReverseExemptQuantityRequest`.
 */
export async function reverseExemptQuantity(
  deps: ReverseExemptQuantityDeps,
  request: ReverseExemptQuantityRequest,
): Promise<ReverseExemptQuantityResponse> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  const fingerprint = fingerprintRequest(request);
  const existing = await deps.repo.findIdempotencyRecord(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new ReverseExemptQuantityError(
        ErrorCodes.IDEMPOTENCY_CONFLICT,
        `idempotencyKey "${request.idempotencyKey}" was already used with a different request payload`,
        409,
        { idempotencyKey: request.idempotencyKey },
      );
    }
    return replayResponse(existing.response);
  }

  const releaseId = request.payload.releaseId ?? null;
  const artifacts: ReversalArtifacts = {
    useReversalId: newId(),
    releaseReversalId: releaseId === null ? null : newId(),
    resolutionId: newId(),
    inventoryBalanceId: newId(),
    inventoryDimensionBalanceId: newId(),
    inventoryAvailabilityStateId: newId(),
  };

  const commit = await deps.repo.commitReversal({
    controlId: request.payload.control.id,
    expectedControlVersion: BigInt(request.payload.control.expectedVersion),
    approvalBindingId: request.payload.approval.approvalBinding.id,
    expectedApprovalBindingVersion: BigInt(request.payload.approval.approvalBinding.expectedVersion),
    quantityMicro: toMicroUnits(request.payload.quantity.value),
    artifacts,
  });

  const result: ReverseExemptQuantityResult = {
    basisRevisionId: request.payload.basisRevisionId,
    basisUseId: request.payload.basisUseId,
    useReversalId: artifacts.useReversalId,
    resolutionId: artifacts.resolutionId,
    control: {
      basisRevisionId: request.payload.basisRevisionId,
      controlId: request.payload.control.id,
      version: commit.controlVersion.toString(),
    },
  };
  if (releaseId !== null) {
    result.releaseId = releaseId;
    if (artifacts.releaseReversalId !== null) result.releaseReversalId = artifacts.releaseReversalId;
  }

  const response: ReverseExemptQuantityResponse = {
    status: 'completed',
    receipt: {
      receiptId: newId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      completedAt: formatCompletedAt(now()),
      resultKind: RESULT_KIND,
      replayed: false,
      affectedObjects: buildAffectedObjects(request, artifacts, commit),
    },
    result,
  };

  await deps.repo.saveIdempotencyRecord({
    key: request.idempotencyKey,
    fingerprint,
    response,
  });

  return response;
}

/* ------------------------------------------------------------------ */
/* Handler layer                                                       */
/* ------------------------------------------------------------------ */

export type ReverseExemptQuantityHandler = (raw: unknown) => Promise<ReverseExemptQuantityResponse>;

export function createReverseExemptQuantityHandler(
  deps: ReverseExemptQuantityDeps,
): ReverseExemptQuantityHandler {
  return async function handle(raw: unknown): Promise<ReverseExemptQuantityResponse> {
    const request = parseReverseExemptQuantityRequest(raw);
    return reverseExemptQuantity(deps, request);
  };
}

export async function handleReverseExemptQuantity(
  raw: unknown,
  deps: ReverseExemptQuantityDeps,
): Promise<ReverseExemptQuantityResponse> {
  return createReverseExemptQuantityHandler(deps)(raw);
}

export function toErrorEnvelope(error: unknown): {
  status: number;
  body: { error: { code: string; message: string; details: Record<string, unknown> } };
} {
  if (isReverseExemptQuantityError(error)) {
    return {
      status: error.status,
      body: { error: { code: error.code, message: error.message, details: error.details } },
    };
  }
  const message = error instanceof Error ? error.message : 'unexpected error';
  return {
    status: 500,
    body: { error: { code: 'INTERNAL_ERROR', message, details: {} } },
  };
}
