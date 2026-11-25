import { createHash, randomUUID } from 'node:crypto';

/** 命令码，与冻结契约 rule.knowledgeAI.createDraft 对齐 */
export const COMMAND_CODE = 'rule.knowledgeAI.createDraft' as const;
/** 请求 schemaVersion 常量 */
export const SCHEMA_VERSION = 'u21-native-rule-authoring.2' as const;

/** 完成时间必须符合 date-time 微秒精度格式 */
export const COMPLETED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_BIGINT_MAX = 9223372036854775807n;

/** 服务端错误码（handler 层统一向外抛出） */
export type RuleKnowledgeAIErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'VERSION_CONFLICT'
  | 'INTERNAL';

export class RuleKnowledgeAIError extends Error {
  readonly code: RuleKnowledgeAIErrorCode;
  readonly field: string | undefined;

  constructor(code: RuleKnowledgeAIErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'RuleKnowledgeAIError';
    this.code = code;
    this.field = field;
  }
}

function invalid(field: string, message: string): RuleKnowledgeAIError {
  return new RuleKnowledgeAIError('INVALID_ARGUMENT', `${field} ${message}`, field);
}

/* ------------------------------------------------------------------ */
/* 契约字段类型                                                        */
/* ------------------------------------------------------------------ */

export const TOOL_NAMES = ['print_label', 'print_report', 'scan_document', 'read_device'] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
const TOOL_NAME_SET: ReadonlySet<string> = new Set(TOOL_NAMES);

export interface RevisionPointer {
  id: string;
  expectedVersion: number;
}

export interface KnowledgeAIParameters {
  sourceReviewRevision?: RevisionPointer;
  accessPolicyRevision?: RevisionPointer;
  modelPolicyRevision?: RevisionPointer;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maximumToolSteps?: number;
  toolAllowlist?: ToolName[];
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    parameterFamily: 'knowledgeAI';
    definition: { id: string; expectedVersion: string };
    profileAdoptionId: string;
    engineManifestRevisionId: string;
    parameters: KnowledgeAIParameters;
  };
}

export interface CasRevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: 'business_rule_revision' | 'rule_revision_control';
  objectId: string;
  revisionRef: CasRevisionRef;
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: 'native_rule_authored';
  replayed: boolean;
  affectedObjects: [AffectedObject, AffectedObject];
}

export interface CreateDraftResult {
  ruleRevisionId: string;
  ruleVersion: string;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
  result: CreateDraftResult;
}

/* ------------------------------------------------------------------ */
/* repo 层（内存实现，可被真实持久层替换）                              */
/* ------------------------------------------------------------------ */

export interface StoredCommand {
  requestHash: string;
  response: CreateDraftResponse;
}

export interface CommitInput {
  ruleId: string;
  ruleRevisionId: string;
  committedRuleVersion: bigint;
  committedControlVersion: bigint;
}

export interface CreateDraftRepo {
  findCommand(idempotencyKey: string): StoredCommand | undefined;
  saveCommand(idempotencyKey: string, command: StoredCommand): void;
  getRevisionVersion(ruleId: string): bigint | undefined;
  getControlVersion(ruleId: string): bigint | undefined;
  commit(input: CommitInput): void;
}

export function createInMemoryRepo(): CreateDraftRepo {
  const commands = new Map<string, StoredCommand>();
  const revisionVersions = new Map<string, bigint>();
  const controlVersions = new Map<string, bigint>();

  return {
    findCommand(idempotencyKey) {
      return commands.get(idempotencyKey);
    },
    saveCommand(idempotencyKey, command) {
      commands.set(idempotencyKey, command);
    },
    getRevisionVersion(ruleId) {
      return revisionVersions.get(ruleId);
    },
    getControlVersion(ruleId) {
      return controlVersions.get(ruleId);
    },
    commit(input) {
      revisionVersions.set(input.ruleId, input.committedRuleVersion);
      controlVersions.set(input.ruleId, input.committedControlVersion);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 校验工具                                                            */
/* ------------------------------------------------------------------ */

export function isPositiveBigintString(value: string): boolean {
  if (!/^[1-9][0-9]{0,18}$/.test(value)) {
    return false;
  }
  return BigInt(value) <= POSITIVE_BIGINT_MAX;
}

export function formatMicroUtc(date: Date): string {
  const iso = date.toISOString();
  const datePart = iso.slice(0, 10);
  const timePart = iso.slice(11, 19);
  const millis = iso.slice(20, 23);
  return `${datePart}T${timePart}.${millis}000Z`;
}

function deriveUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  const variantNibble = ((Number.parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variantNibble}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

function asObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(field, 'must be an object');
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  field: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw invalid(`${field}.${key}`, 'is not an allowed property');
    }
  }
}

function requireString(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    throw invalid(field, 'must be a string');
  }
  if (value.length < min || value.length > max) {
    throw invalid(field, `length must be between ${min} and ${max}`);
  }
  return value;
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw invalid(field, 'must be a uuid');
  }
  return value;
}

function requireBigintString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isPositiveBigintString(value)) {
    throw invalid(field, 'must be a positive BIGINT decimal string');
  }
  return value;
}

function requireNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw invalid(field, 'must be a non-negative integer');
  }
  return value;
}

function requirePositiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalid(field, 'must be a positive integer');
  }
  return value;
}

function requireIsoDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    throw invalid(field, 'must be a date in YYYY-MM-DD format');
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const parsed = new Date(Date.UTC(year, month - 1, day));
  const isRealDate =
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day;
  if (!isRealDate) {
    throw invalid(field, 'must be a real calendar date');
  }
  return value;
}

function parseRevisionPointer(value: unknown, field: string): RevisionPointer {
  const obj = asObject(value, field);
  rejectUnknownKeys(obj, new Set(['id', 'expectedVersion']), field);
  return {
    id: requireUuid(obj.id, `${field}.id`),
    expectedVersion: requirePositiveInteger(obj.expectedVersion, `${field}.expectedVersion`),
  };
}

function parseToolAllowlist(value: unknown): ToolName[] {
  const field = 'payload.parameters.toolAllowlist';
  if (!Array.isArray(value)) {
    throw invalid(field, 'must be an array');
  }
  if (value.length > 500) {
    throw invalid(field, 'must contain at most 500 items');
  }
  const result: ToolName[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item: unknown = value[index];
    if (typeof item !== 'string' || !TOOL_NAME_SET.has(item)) {
      throw invalid(`${field}[${index}]`, `must be one of ${TOOL_NAMES.join(', ')}`);
    }
    result.push(item as ToolName);
  }
  return result;
}

function parseParameters(value: unknown): KnowledgeAIParameters {
  if (value === undefined) {
    return {};
  }
  const obj = asObject(value, 'payload.parameters');
  const parameters: KnowledgeAIParameters = {};

  if (obj.sourceReviewRevision !== undefined) {
    parameters.sourceReviewRevision = parseRevisionPointer(
      obj.sourceReviewRevision,
      'payload.parameters.sourceReviewRevision',
    );
  }
  if (obj.accessPolicyRevision !== undefined) {
    parameters.accessPolicyRevision = parseRevisionPointer(
      obj.accessPolicyRevision,
      'payload.parameters.accessPolicyRevision',
    );
  }
  if (obj.modelPolicyRevision !== undefined) {
    parameters.modelPolicyRevision = parseRevisionPointer(
      obj.modelPolicyRevision,
      'payload.parameters.modelPolicyRevision',
    );
  }
  if (obj.maxInputTokens !== undefined) {
    parameters.maxInputTokens = requireNonNegativeInteger(
      obj.maxInputTokens,
      'payload.parameters.maxInputTokens',
    );
  }
  if (obj.maxOutputTokens !== undefined) {
    parameters.maxOutputTokens = requireNonNegativeInteger(
      obj.maxOutputTokens,
      'payload.parameters.maxOutputTokens',
    );
  }
  if (obj.maximumToolSteps !== undefined) {
    parameters.maximumToolSteps = requireNonNegativeInteger(
      obj.maximumToolSteps,
      'payload.parameters.maximumToolSteps',
    );
  }
  if (obj.toolAllowlist !== undefined) {
    parameters.toolAllowlist = parseToolAllowlist(obj.toolAllowlist);
  }

  return parameters;
}

const REQUEST_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'payload',
]);
const PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'parameterFamily',
  'definition',
  'profileAdoptionId',
  'engineManifestRevisionId',
  'parameters',
]);
const DEFINITION_KEYS: ReadonlySet<string> = new Set(['id', 'expectedVersion']);

/** handler 入参校验：把 unknown 收敛为冻结契约的请求类型 */
export function parseCreateDraftRequest(rawInput: unknown): CreateDraftRequest {
  const obj = asObject(rawInput, 'request');
  rejectUnknownKeys(obj, REQUEST_KEYS, 'request');

  if (obj.schemaVersion !== SCHEMA_VERSION) {
    throw invalid('schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = requireString(obj.idempotencyKey, 'idempotencyKey', 1, 128);
  const businessDate = requireIsoDate(obj.businessDate, 'businessDate');
  const reason = requireString(obj.reason, 'reason', 1, 2000);

  const payloadObj = asObject(obj.payload, 'payload');
  rejectUnknownKeys(payloadObj, PAYLOAD_KEYS, 'payload');
  if (payloadObj.parameterFamily !== 'knowledgeAI') {
    throw invalid('payload.parameterFamily', 'must equal "knowledgeAI"');
  }

  const definitionObj = asObject(payloadObj.definition, 'payload.definition');
  rejectUnknownKeys(definitionObj, DEFINITION_KEYS, 'payload.definition');

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: {
      parameterFamily: 'knowledgeAI',
      definition: {
        id: requireUuid(definitionObj.id, 'payload.definition.id'),
        expectedVersion: requireBigintString(
          definitionObj.expectedVersion,
          'payload.definition.expectedVersion',
        ),
      },
      profileAdoptionId: requireUuid(payloadObj.profileAdoptionId, 'payload.profileAdoptionId'),
      engineManifestRevisionId: requireUuid(
        payloadObj.engineManifestRevisionId,
        'payload.engineManifestRevisionId',
      ),
      parameters: parseParameters(payloadObj.parameters),
    },
  };
}

/* ------------------------------------------------------------------ */
/* 幂等指纹                                                            */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${stableStringify(entryValue)}`);
  return `{${entries.join(',')}}`;
}

export function hashRequest(request: CreateDraftRequest): string {
  return createHash('sha256').update(stableStringify(request)).digest('hex');
}

/* ------------------------------------------------------------------ */
/* 响应契约自检                                                        */
/* ------------------------------------------------------------------ */

function assertResponseContract(response: CreateDraftResponse): void {
  const fail = (detail: string): never => {
    throw new RuleKnowledgeAIError(
      'INTERNAL',
      `constructed response violates the frozen contract: ${detail}`,
    );
  };

  if (response.status !== 'completed') {
    fail('status');
  }
  const { receipt, result } = response;
  if (!UUID_PATTERN.test(receipt.receiptId)) {
    fail('receipt.receiptId');
  }
  if (receipt.commandCode !== COMMAND_CODE) {
    fail('receipt.commandCode');
  }
  if (receipt.idempotencyKey.length < 1 || receipt.idempotencyKey.length > 128) {
    fail('receipt.idempotencyKey');
  }
  if (!COMPLETED_AT_PATTERN.test(receipt.completedAt)) {
    fail('receipt.completedAt');
  }
  if (receipt.resultKind !== 'native_rule_authored') {
    fail('receipt.resultKind');
  }
  if (receipt.affectedObjects.length !== 2) {
    fail('receipt.affectedObjects.length');
  }
  const objectTypes = receipt.affectedObjects
    .map((object) => object.objectType)
    .sort()
    .join(',');
  if (objectTypes !== 'business_rule_revision,rule_revision_control') {
    fail('receipt.affectedObjects.objectType');
  }
  for (const object of receipt.affectedObjects) {
    if (!UUID_PATTERN.test(object.objectId)) {
      fail('receipt.affectedObjects.objectId');
    }
    if (object.revisionRef.kind !== 'cas') {
      fail('receipt.affectedObjects.revisionRef.kind');
    }
    if (!isPositiveBigintString(object.revisionRef.committedVersion)) {
      fail('receipt.affectedObjects.revisionRef.committedVersion');
    }
  }
  if (!UUID_PATTERN.test(result.ruleRevisionId)) {
    fail('result.ruleRevisionId');
  }
  if (!isPositiveBigintString(result.ruleVersion)) {
    fail('result.ruleVersion');
  }
}

/* ------------------------------------------------------------------ */
/* service + handler                                                   */
/* ------------------------------------------------------------------ */

export interface CreateDraftContext {
  repo: CreateDraftRepo;
  now: () => Date;
  newId: () => string;
}

const defaultContext: CreateDraftContext = {
  repo: createInMemoryRepo(),
  now: () => new Date(),
  newId: () => randomUUID(),
};

/**
 * rule.knowledgeAI.createDraft
 * 入参校验 -> 幂等查重 -> CAS 版本推进 -> 构造 receipt/result -> 落库
 */
export async function createDraftKnowledgeAIRule(
  rawInput: unknown,
  overrides: Partial<CreateDraftContext> = {},
): Promise<CreateDraftResponse> {
  const ctx: CreateDraftContext = { ...defaultContext, ...overrides };
  const request = parseCreateDraftRequest(rawInput);
  const requestHash = hashRequest(request);

  const stored = ctx.repo.findCommand(request.idempotencyKey);
  if (stored !== undefined) {
    if (stored.requestHash !== requestHash) {
      throw new RuleKnowledgeAIError(
        'IDEMPOTENCY_KEY_REUSED',
        `idempotencyKey "${request.idempotencyKey}" was already used with a different request payload`,
        'idempotencyKey',
      );
    }
    return {
      status: 'completed',
      receipt: { ...stored.response.receipt, replayed: true },
      result: { ...stored.response.result },
    };
  }

  const ruleRevisionId = request.payload.definition.id;
  const expectedRuleVersion = BigInt(request.payload.definition.expectedVersion);
  const currentRuleVersion = ctx.repo.getRevisionVersion(ruleRevisionId);

  if (currentRuleVersion !== undefined && currentRuleVersion !== expectedRuleVersion) {
    throw new RuleKnowledgeAIError(
      'VERSION_CONFLICT',
      `expectedVersion ${expectedRuleVersion.toString()} does not match committed version ${currentRuleVersion.toString()} for rule ${ruleRevisionId}`,
      'payload.definition.expectedVersion',
    );
  }

  const committedRuleVersion = expectedRuleVersion + 1n;
  const committedControlVersion = (ctx.repo.getControlVersion(ruleRevisionId) ?? 0n) + 1n;
  const controlObjectId = deriveUuid(`${COMMAND_CODE}:${ruleRevisionId}:rule_revision_control`);

  const affectedObjects: [AffectedObject, AffectedObject] = [
    {
      objectType: 'business_rule_revision',
      objectId: ruleRevisionId,
      revisionRef: { kind: 'cas', committedVersion: committedRuleVersion.toString() },
    },
    {
      objectType: 'rule_revision_control',
      objectId: controlObjectId,
      revisionRef: { kind: 'cas', committedVersion: committedControlVersion.toString() },
    },
  ];

  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId: ctx.newId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      completedAt: formatMicroUtc(ctx.now()),
      resultKind: 'native_rule_authored',
      replayed: false,
      affectedObjects,
    },
    result: {
      ruleRevisionId,
      ruleVersion: committedRuleVersion.toString(),
    },
  };

  assertResponseContract(response);

  ctx.repo.commit({
    ruleId: ruleRevisionId,
    ruleRevisionId,
    committedRuleVersion,
    committedControlVersion,
  });
  ctx.repo.saveCommand(request.idempotencyKey, { requestHash, response });

  return response;
}
