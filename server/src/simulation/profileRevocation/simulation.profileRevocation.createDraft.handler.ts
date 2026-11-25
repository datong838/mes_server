/**
 * M-simulation / simulation.profileRevocation.createDraft
 *
 * 分层：
 *  - handler : createDraftHandler / handleCreateDraftRequest（入参校验 + 编排 + 错误码）
 *  - service : createProfileRevocationDraft（业务规则：幂等重放、CAS 版本推进）
 *  - repo    : InMemoryProfileRevocationDraftRepo（以 idempotencyKey 为唯一键存取）
 *
 * 错误码：INVALID_ARGUMENT | IDEMPOTENCY_CONFLICT | VERSION_EXHAUSTED
 * 契约：cloud/contracts/schemas/simulation.profileRevocation.createDraft.{request,response}.schema.json（只读）
 */
import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'simulation.profileRevocation.createDraft' as const;
export const SCHEMA_VERSION = 'u23-simulation-governance.design.1' as const;
export const RESULT_KIND = 'draft' as const;
export const MAX_BIGINT_DECIMAL = '9223372036854775807';

const MAX_BIGINT_VALUE = BigInt(MAX_BIGINT_DECIMAL);
const BIGINT_ONE = BigInt(1);

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_BIGINT_PATTERN = /^[1-9][0-9]{0,18}$/;

/* ------------------------------------------------------------------ errors */

export type SimulationErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_EXHAUSTED';

export class SimulationProfileRevocationError extends Error {
  readonly code: SimulationErrorCode;
  readonly path?: string | undefined;

  constructor(code: SimulationErrorCode, message: string, path?: string) {
    super(message);
    this.name = 'SimulationProfileRevocationError';
    this.code = code;
    this.path = path;
  }
}

function invalid(message: string, path?: string): never {
  throw new SimulationProfileRevocationError('INVALID_ARGUMENT', message, path);
}

/* ------------------------------------------------------------------ types */

export interface ProfileControlRef {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface ImpactSnapshotRef {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface RevocationScope {
  readonly legalEntityIds: readonly string[];
  readonly siteIds: readonly string[];
  readonly purposeCode: 'simulation_governance';
}

export interface CreateDraftPayload {
  readonly profileRevisionId: string;
  readonly profileControl: ProfileControlRef;
  readonly impactSnapshot: ImpactSnapshotRef;
  readonly governancePolicyRevisionId: string;
  readonly scope: RevocationScope;
  readonly sourceEvidenceRevisionIds?: readonly string[];
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: CreateDraftPayload;
}

export interface CasRevisionRef {
  readonly kind: 'cas';
  readonly committedVersion: string;
}

export interface DomainDraftObject {
  readonly objectType: 'domain_draft';
  readonly objectId: string;
  readonly revisionRef: CasRevisionRef;
}

export interface CreateDraftReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: typeof RESULT_KIND;
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: readonly DomainDraftObject[];
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: CreateDraftReceipt;
}

/* ------------------------------------------------------------------ guards */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`unknown property "${key}" at ${path}`, path === '$' ? key : `${path}.${key}`);
    }
  }
}

function requireBoundedString(
  value: unknown,
  path: string,
  minLength: number,
  maxLength: number,
): string {
  if (typeof value !== 'string') invalid(`${path} must be a string`, path);
  if (value.length < minLength || value.length > maxLength) {
    invalid(`${path} length must be between ${minLength} and ${maxLength}`, path);
  }
  return value;
}

function requireUuid(value: unknown, path: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    invalid(`${path} must be a uuid`, path);
  }
  return value;
}

function requireBusinessDate(value: unknown, path: string): string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    invalid(`${path} must be an ISO date (YYYY-MM-DD)`, path);
  }
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    invalid(`${path} is not a real calendar date`, path);
  }
  return value;
}

/** 正 BIGINT 的十进制字符串（不含前导零、不超 9223372036854775807），不使用 JS number。 */
function requireExpectedVersion(value: unknown, path: string): string {
  if (typeof value !== 'string') invalid(`${path} must be a decimal string`, path);
  if (value.length < 1 || value.length > 19) invalid(`${path} must be 1..19 characters`, path);
  if (!POSITIVE_BIGINT_PATTERN.test(value)) {
    invalid(`${path} must be a positive BIGINT decimal string without leading zeros`, path);
  }
  if (BigInt(value) > MAX_BIGINT_VALUE) invalid(`${path} exceeds BIGINT max`, path);
  return value;
}

function requireUuidArray(
  value: unknown,
  path: string,
  minItems: number,
  maxItems: number,
): string[] {
  if (!Array.isArray(value)) invalid(`${path} must be an array`, path);
  if (value.length < minItems || value.length > maxItems) {
    invalid(`${path} must contain between ${minItems} and ${maxItems} items`, path);
  }
  return value.map((item: unknown, index: number) => requireUuid(item, `${path}[${index}]`));
}

/* -------------------------------------------------------------- validation */

const TOP_LEVEL_KEYS = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'] as const;
const PAYLOAD_KEYS = [
  'profileRevisionId',
  'profileControl',
  'impactSnapshot',
  'governancePolicyRevisionId',
  'scope',
  'sourceEvidenceRevisionIds',
] as const;
const CAS_REF_KEYS = ['id', 'expectedVersion'] as const;
const SCOPE_KEYS = ['legalEntityIds', 'siteIds', 'purposeCode'] as const;

function validateCasRef(value: unknown, path: string): ProfileControlRef {
  if (!isPlainObject(value)) invalid(`${path} must be an object`, path);
  assertKnownKeys(value, CAS_REF_KEYS, path);
  return {
    id: requireUuid(value.id, `${path}.id`),
    expectedVersion: requireExpectedVersion(value.expectedVersion, `${path}.expectedVersion`),
  };
}

function validateScope(value: unknown, path: string): RevocationScope {
  if (!isPlainObject(value)) invalid(`${path} must be an object`, path);
  assertKnownKeys(value, SCOPE_KEYS, path);
  const legalEntityIds = requireUuidArray(value.legalEntityIds, `${path}.legalEntityIds`, 1, 100);
  const siteIds = requireUuidArray(value.siteIds, `${path}.siteIds`, 0, 500);
  if (value.purposeCode !== 'simulation_governance') {
    invalid(`${path}.purposeCode must be "simulation_governance"`, `${path}.purposeCode`);
  }
  return { legalEntityIds, siteIds, purposeCode: 'simulation_governance' };
}

function validatePayload(value: unknown, path: string): CreateDraftPayload {
  if (!isPlainObject(value)) invalid(`${path} must be an object`, path);
  assertKnownKeys(value, PAYLOAD_KEYS, path);

  const profileRevisionId = requireUuid(value.profileRevisionId, `${path}.profileRevisionId`);
  const profileControl = validateCasRef(value.profileControl, `${path}.profileControl`);
  const impactSnapshot = validateCasRef(value.impactSnapshot, `${path}.impactSnapshot`);
  const governancePolicyRevisionId = requireUuid(
    value.governancePolicyRevisionId,
    `${path}.governancePolicyRevisionId`,
  );
  const scope = validateScope(value.scope, `${path}.scope`);

  const base: CreateDraftPayload = {
    profileRevisionId,
    profileControl,
    impactSnapshot,
    governancePolicyRevisionId,
    scope,
  };

  if (value.sourceEvidenceRevisionIds === undefined) return base;

  const sourceEvidenceRevisionIds = requireUuidArray(
    value.sourceEvidenceRevisionIds,
    `${path}.sourceEvidenceRevisionIds`,
    1,
    100,
  );
  return { ...base, sourceEvidenceRevisionIds };
}

export function validateCreateDraftRequest(input: unknown): CreateDraftRequest {
  if (!isPlainObject(input)) invalid('request body must be a JSON object', '$');
  assertKnownKeys(input, TOP_LEVEL_KEYS, '$');

  if (input.schemaVersion !== SCHEMA_VERSION) {
    invalid(`schemaVersion must be "${SCHEMA_VERSION}"`, 'schemaVersion');
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: requireBoundedString(input.idempotencyKey, 'idempotencyKey', 1, 128),
    businessDate: requireBusinessDate(input.businessDate, 'businessDate'),
    reason: requireBoundedString(input.reason, 'reason', 1, 2000),
    payload: validatePayload(input.payload, 'payload'),
  };
}

/* -------------------------------------------------------------------- repo */

export interface StoredDraftCommand {
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly response: CreateDraftResponse;
}

export interface ProfileRevocationDraftRepo {
  findByIdempotencyKey(idempotencyKey: string): StoredDraftCommand | undefined;
  save(record: StoredDraftCommand): void;
}

export class InMemoryProfileRevocationDraftRepo implements ProfileRevocationDraftRepo {
  private readonly store = new Map<string, StoredDraftCommand>();

  findByIdempotencyKey(idempotencyKey: string): StoredDraftCommand | undefined {
    return this.store.get(idempotencyKey);
  }

  save(record: StoredDraftCommand): void {
    this.store.set(record.idempotencyKey, record);
  }

  get size(): number {
    return this.store.size;
  }
}

const defaultRepo = new InMemoryProfileRevocationDraftRepo();

/* ----------------------------------------------------------------- service */

export interface CreateDraftDeps {
  readonly repo?: ProfileRevocationDraftRepo;
  readonly now?: () => Date;
  readonly generateId?: () => string;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item: unknown) => canonicalize(item));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function fingerprintRequest(request: CreateDraftRequest): string {
  return JSON.stringify(
    canonicalize({
      businessDate: request.businessDate,
      reason: request.reason,
      payload: request.payload,
    }),
  );
}

function nextCommittedVersion(expectedVersion: string, path: string): string {
  const expected = BigInt(expectedVersion);
  if (expected >= MAX_BIGINT_VALUE) {
    throw new SimulationProfileRevocationError(
      'VERSION_EXHAUSTED',
      `${path} is already at BIGINT max; the CAS version cannot be advanced`,
      path,
    );
  }
  return (expected + BIGINT_ONE).toString();
}

function replayOf(stored: CreateDraftResponse): CreateDraftResponse {
  return {
    status: 'completed',
    receipt: { ...stored.receipt, replayed: true },
  };
}

export async function createProfileRevocationDraft(
  input: unknown,
  deps: CreateDraftDeps = {},
): Promise<CreateDraftResponse> {
  const request = validateCreateDraftRequest(input);
  const repo = deps.repo ?? defaultRepo;
  const now = deps.now ?? (() => new Date());
  const generateId = deps.generateId ?? (() => randomUUID());

  const fingerprint = fingerprintRequest(request);
  const existing = repo.findByIdempotencyKey(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new SimulationProfileRevocationError(
        'IDEMPOTENCY_CONFLICT',
        `idempotencyKey "${request.idempotencyKey}" was already used with a different request body`,
        'idempotencyKey',
      );
    }
    return replayOf(existing.response);
  }

  const committedVersion = nextCommittedVersion(
    request.payload.profileControl.expectedVersion,
    'payload.profileControl.expectedVersion',
  );
  // impactSnapshot 的 expectedVersion 同样必须可推进，否则草稿无法引用快照。
  nextCommittedVersion(
    request.payload.impactSnapshot.expectedVersion,
    'payload.impactSnapshot.expectedVersion',
  );

  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId: generateId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      resultKind: RESULT_KIND,
      completedAt: now().toISOString(),
      replayed: false,
      affectedObjects: [
        {
          objectType: 'domain_draft',
          objectId: generateId(),
          revisionRef: { kind: 'cas', committedVersion },
        },
      ],
    },
  };

  repo.save({ idempotencyKey: request.idempotencyKey, fingerprint, response });
  return response;
}

/* ----------------------------------------------------------------- handler */

export type CreateDraftHandlerResult =
  | { readonly ok: true; readonly response: CreateDraftResponse }
  | {
      readonly ok: false;
      readonly code: SimulationErrorCode;
      readonly message: string;
      readonly path?: string | undefined;
    };

/** 传输层入口：校验 + 编排，失败抛出带错误码的 SimulationProfileRevocationError。 */
export async function createDraftHandler(
  input: unknown,
  deps: CreateDraftDeps = {},
): Promise<CreateDraftResponse> {
  return createProfileRevocationDraft(input, deps);
}

/** 非抛出式包装，便于 HTTP/CLI 层直接映射错误码到状态码。 */
export async function handleCreateDraftRequest(
  input: unknown,
  deps: CreateDraftDeps = {},
): Promise<CreateDraftHandlerResult> {
  try {
    const response = await createProfileRevocationDraft(input, deps);
    return { ok: true, response };
  } catch (error) {
    if (error instanceof SimulationProfileRevocationError) {
      const failure: CreateDraftHandlerResult = {
        ok: false,
        code: error.code,
        message: error.message,
      };
      return error.path === undefined ? failure : { ...failure, path: error.path };
    }
    throw error;
  }
}
