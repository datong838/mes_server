import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';

/**
 * rule.scenarioSuite.createDraft
 * 分层：handler(入参校验+编排) / service(幂等、CAS、摘要) / repo(内存实现，可替换持久化)。
 */

export const COMMAND_CODE = 'rule.scenarioSuite.createDraft' as const;
export const REQUEST_SCHEMA_VERSION = 'u23-simulation-suite.design.1' as const;
export const DRAFT_TYPE = 'rule.scenarioSuite' as const;
export const RESULT_KIND = 'draft' as const;

const MAX_JSON_BYTES = 65536;
const MAX_JSON_DEPTH = 64;
const MAX_CASES = 1000;
const MAX_CASE_NO = 2147483647;
const BIGINT_MAX = 9223372036854775807n;
const CAS_KIND = 'cas' as const;

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'NOT_FOUND'
  | 'INTERNAL';

export class RuleCommandError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, httpStatus: number, details?: Record<string, unknown>) {
    super(message);
    this.name = 'RuleCommandError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

function invalid(field: string, message: string, details?: Record<string, unknown>): RuleCommandError {
  return new RuleCommandError('INVALID_ARGUMENT', `invalid field "${field}": ${message}`, 400, {
    field,
    ...(details ?? {}),
  });
}

/* ---------- 冻结契约的 TypeScript 投影 ---------- */

export interface CaseInput {
  readonly caseKey: string;
  readonly caseNo: number;
  readonly inputJson: string;
  readonly expectedJson: string;
}

export interface DefinitionInput {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface PayloadInput {
  readonly definition: DefinitionInput;
  readonly suiteCode: string;
  readonly purpose: 'simulation';
  readonly inputSchemaRevisionId: string;
  readonly expectedSchemaRevisionId: string;
  readonly policyRevisionId: string;
  readonly draftPolicyRevisionId: string;
  readonly sourceDocumentRevisionId: string;
  readonly cases: readonly CaseInput[];
  readonly simulationAdoptionId?: string;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof REQUEST_SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef: string;
  readonly dependencySnapshotId: string;
  readonly payload: PayloadInput;
}

export interface AffectedObject {
  readonly objectType: 'domain_draft';
  readonly objectId: string;
  readonly revisionRef: { readonly kind: typeof CAS_KIND; readonly committedVersion: string };
}

export interface Receipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: typeof RESULT_KIND;
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObject[];
}

export interface DraftResult {
  readonly draftId: string;
  readonly draftVersion: string;
  readonly draftRevisionId: string;
  readonly contentDigest: string;
  readonly draftType: typeof DRAFT_TYPE;
  readonly state: 'draft';
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: Receipt;
  readonly result: DraftResult;
}

/* ---------- 基础校验 ---------- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const BIGINT_RE = /^[1-9][0-9]{0,18}$/;

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(field, 'expected object');
  }
  return value as Record<string, unknown>;
}

function requireBoundedString(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') throw invalid(field, 'expected string');
  if (value.length < min) throw invalid(field, `length must be >= ${min}`);
  if (value.length > max) throw invalid(field, `length must be <= ${max}`);
  return value;
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw invalid(field, 'expected uuid');
  return value;
}

function requireBigintString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !BIGINT_RE.test(value)) {
    throw invalid(field, 'expected positive BIGINT decimal string');
  }
  if (BigInt(value) > BIGINT_MAX) throw invalid(field, 'exceeds signed 64-bit BIGINT range');
  return value;
}

function requireBusinessDate(value: unknown): string {
  if (typeof value !== 'string') throw invalid('businessDate', 'expected date string');
  const match = DATE_RE.exec(value);
  if (!match) throw invalid('businessDate', 'expected YYYY-MM-DD');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    throw invalid('businessDate', 'expected YYYY-MM-DD');
  }
  const probe = new Date(Date.UTC(2000, 0, 1));
  probe.setUTCFullYear(year, month - 1, day);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw invalid('businessDate', 'not a real calendar date');
  }
  return value;
}

/* ---------- 严格 JSON：拒重复键 / NaN / Infinity / 深度>64 ---------- */

class StrictJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StrictJsonError';
  }
}

class StrictJsonParser {
  private index = 0;

  constructor(private readonly text: string) {}

  parseDocument(): unknown {
    this.skipWhitespace();
    const value = this.parseValue(0);
    this.skipWhitespace();
    if (this.index !== this.text.length) throw this.fail('unexpected trailing content');
    return value;
  }

  private fail(message: string): StrictJsonError {
    return new StrictJsonError(`${message} at offset ${this.index}`);
  }

  private current(): string {
    return this.text.charAt(this.index);
  }

  private skipWhitespace(): void {
    for (;;) {
      const ch = this.current();
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        this.index += 1;
        continue;
      }
      return;
    }
  }

  private parseValue(depth: number): unknown {
    if (depth > MAX_JSON_DEPTH) throw this.fail(`nesting deeper than ${MAX_JSON_DEPTH}`);
    const ch = this.current();
    if (ch === '') throw this.fail('unexpected end of input');
    if (ch === '{') return this.parseObject(depth);
    if (ch === '[') return this.parseArray(depth);
    if (ch === '"') return this.parseString();
    if (ch === '-' || (ch >= '0' && ch <= '9')) return this.parseNumber();
    if (this.text.startsWith('true', this.index)) {
      this.index += 4;
      return true;
    }
    if (this.text.startsWith('false', this.index)) {
      this.index += 5;
      return false;
    }
    if (this.text.startsWith('null', this.index)) {
      this.index += 4;
      return null;
    }
    throw this.fail(`unexpected character ${JSON.stringify(ch)}`);
  }

  private parseObject(depth: number): Record<string, unknown> {
    this.index += 1;
    const result: Record<string, unknown> = {};
    const seen = new Set<string>();
    this.skipWhitespace();
    if (this.current() === '}') {
      this.index += 1;
      return result;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.current() !== '"') throw this.fail('expected object key');
      const key = this.parseString();
      if (seen.has(key)) throw this.fail(`duplicate key ${JSON.stringify(key)}`);
      seen.add(key);
      this.skipWhitespace();
      if (this.current() !== ':') throw this.fail('expected \":\"');
      this.index += 1;
      this.skipWhitespace();
      result[key] = this.parseValue(depth + 1);
      this.skipWhitespace();
      const ch = this.current();
      if (ch === ',') {
        this.index += 1;
        continue;
      }
      if (ch === '}') {
        this.index += 1;
        return result;
      }
      throw this.fail('expected \",\" or \"}\"');
    }
  }

  private parseArray(depth: number): unknown[] {
    this.index += 1;
    const result: unknown[] = [];
    this.skipWhitespace();
    if (this.current() === ']') {
      this.index += 1;
      return result;
    }
    for (;;) {
      this.skipWhitespace();
      result.push(this.parseValue(depth + 1));
      this.skipWhitespace();
      const ch = this.current();
      if (ch === ',') {
        this.index += 1;
        continue;
      }
      if (ch === ']') {
        this.index += 1;
        return result;
      }
      throw this.fail('expected \",\" or \"]\"');
    }
  }

  private parseNumber(): number {
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(this.text.slice(this.index));
    if (!match) throw this.fail('invalid number');
    const raw = match[0];
    if (raw === undefined) throw this.fail('invalid number');
    const value = Number(raw);
    this.index += raw.length;
    if (!Number.isFinite(value)) throw this.fail('NaN/Infinity are not allowed');
    return value;
  }

  private parseString(): string {
    if (this.current() !== '"') throw this.fail('expected string');
    this.index += 1;
    let out = '';
    for (;;) {
      const ch = this.current();
      if (ch === '') throw this.fail('unterminated string');
      if (ch === '"') {
        this.index += 1;
        return out;
      }
      if (ch === '\\') {
        this.index += 1;
        const escape = this.current();
        if (escape === '"') out += '"';
        else if (escape === '\\') out += '\\';
        else if (escape === '/') out += '/';
        else if (escape === 'b') out += '\b';
        else if (escape === 'f') out += '\f';
        else if (escape === 'n') out += '\n';
        else if (escape === 'r') out += '\r';
        else if (escape === 't') out += '\t';
        else if (escape === 'u') {
          const hex = this.text.slice(this.index + 1, this.index + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw this.fail('invalid unicode escape');
          out += String.fromCharCode(parseInt(hex, 16));
          this.index += 4;
        } else {
          throw this.fail('invalid escape sequence');
        }
        this.index += 1;
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) throw this.fail('control character in string');
      out += ch;
      this.index += 1;
    }
  }
}

function parseStrictJson(text: string, field: string): unknown {
  if (Buffer.byteLength(text, 'utf8') > MAX_JSON_BYTES) {
    throw invalid(field, `serialized JSON exceeds ${MAX_JSON_BYTES} bytes`);
  }
  try {
    return new StrictJsonParser(text).parseDocument();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'invalid JSON';
    throw invalid(field, `strict JSON rejected: ${message}`);
  }
}

/* ---------- 入参校验 ---------- */

const ROOT_KEYS = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
]);

function parseCases(raw: unknown): CaseInput[] {
  if (!Array.isArray(raw)) throw invalid('payload.cases', 'expected array');
  if (raw.length < 1) throw invalid('payload.cases', 'must contain at least 1 case');
  if (raw.length > MAX_CASES) throw invalid('payload.cases', `must contain at most ${MAX_CASES} cases`);

  const seenKeys = new Set<string>();
  const seenNos = new Set<number>();
  const cases: CaseInput[] = [];

  raw.forEach((item, index) => {
    const field = `payload.cases[${index}]`;
    const record = asRecord(item, field);
    const caseKey = requireBoundedString(record.caseKey, `${field}.caseKey`, 1, 128);
    const caseNoRaw = record.caseNo;
    if (
      typeof caseNoRaw !== 'number' ||
      !Number.isInteger(caseNoRaw) ||
      caseNoRaw < 1 ||
      caseNoRaw > MAX_CASE_NO
    ) {
      throw invalid(`${field}.caseNo`, `expected integer in [1, ${MAX_CASE_NO}]`);
    }
    if (seenKeys.has(caseKey)) throw invalid(`${field}.caseKey`, 'duplicate caseKey', { caseKey });
    if (seenNos.has(caseNoRaw)) throw invalid(`${field}.caseNo`, 'duplicate caseNo', { caseNo: caseNoRaw });

    const inputJson = requireBoundedString(record.inputJson, `${field}.inputJson`, 1, MAX_JSON_BYTES);
    parseStrictJson(inputJson, `${field}.inputJson`);
    const expectedJson = requireBoundedString(record.expectedJson, `${field}.expectedJson`, 1, MAX_JSON_BYTES);
    parseStrictJson(expectedJson, `${field}.expectedJson`);

    seenKeys.add(caseKey);
    seenNos.add(caseNoRaw);
    cases.push({ caseKey, caseNo: caseNoRaw, inputJson, expectedJson });
  });

  return cases;
}

function parsePayload(raw: unknown): PayloadInput {
  const record = asRecord(raw, 'payload');
  const definition = asRecord(record.definition, 'payload.definition');
  const definitionId = requireUuid(definition.id, 'payload.definition.id');
  const expectedVersion = requireBigintString(definition.expectedVersion, 'payload.definition.expectedVersion');
  if (record.purpose !== 'simulation') throw invalid('payload.purpose', 'must equal \"simulation\"');

  const payload: PayloadInput = {
    definition: { id: definitionId, expectedVersion },
    suiteCode: requireBoundedString(record.suiteCode, 'payload.suiteCode', 1, 128),
    purpose: 'simulation',
    inputSchemaRevisionId: requireUuid(record.inputSchemaRevisionId, 'payload.inputSchemaRevisionId'),
    expectedSchemaRevisionId: requireUuid(record.expectedSchemaRevisionId, 'payload.expectedSchemaRevisionId'),
    policyRevisionId: requireUuid(record.policyRevisionId, 'payload.policyRevisionId'),
    draftPolicyRevisionId: requireUuid(record.draftPolicyRevisionId, 'payload.draftPolicyRevisionId'),
    sourceDocumentRevisionId: requireUuid(record.sourceDocumentRevisionId, 'payload.sourceDocumentRevisionId'),
    cases: parseCases(record.cases),
  };

  if (record.simulationAdoptionId === undefined) return payload;
  return {
    ...payload,
    simulationAdoptionId: requireUuid(record.simulationAdoptionId, 'payload.simulationAdoptionId'),
  };
}

function parseRequest(raw: unknown): CreateDraftRequest {
  const record = asRecord(raw, '$');
  for (const key of Object.keys(record)) {
    if (!ROOT_KEYS.has(key)) throw invalid(key, 'unknown property');
  }
  if (record.schemaVersion !== REQUEST_SCHEMA_VERSION) {
    throw invalid('schemaVersion', `must equal \"${REQUEST_SCHEMA_VERSION}\"`);
  }
  return {
    schemaVersion: REQUEST_SCHEMA_VERSION,
    idempotencyKey: requireBoundedString(record.idempotencyKey, 'idempotencyKey', 1, 128),
    businessDate: requireBusinessDate(record.businessDate),
    reason: requireBoundedString(record.reason, 'reason', 1, 2000),
    approvalRef: requireUuid(record.approvalRef, 'approvalRef'),
    dependencySnapshotId: requireUuid(record.dependencySnapshotId, 'dependencySnapshotId'),
    payload: parsePayload(record.payload),
  };
}

/* ---------- 摘要 ---------- */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  const body = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',');
  return `{${body}}`;
}

function sha256Hex(value: unknown): string {
  return createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
}

/* ---------- repo ---------- */

export interface DefinitionRecord {
  readonly id: string;
  readonly version: string;
}

export interface StoredReceipt {
  readonly requestDigest: string;
  readonly response: CreateDraftResponse;
}

export interface DraftRecord {
  readonly draftId: string;
  readonly draftVersion: string;
  readonly draftRevisionId: string;
  readonly contentDigest: string;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly createdAt: string;
}

export interface DefinitionRepo {
  get(id: string): Promise<DefinitionRecord | undefined>;
}

export interface DraftRepo {
  findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined>;
  saveReceipt(idempotencyKey: string, receipt: StoredReceipt): Promise<void>;
  insertDraft(record: DraftRecord): Promise<void>;
  findDraft(draftId: string): Promise<DraftRecord | undefined>;
}

export class InMemoryDefinitionRepo implements DefinitionRepo {
  private readonly store = new Map<string, DefinitionRecord>();

  constructor(seed: readonly DefinitionRecord[] = []) {
    for (const record of seed) this.store.set(record.id, record);
  }

  async get(id: string): Promise<DefinitionRecord | undefined> {
    return await this.store.get(id);
  }

  put(record: DefinitionRecord): void {
    this.store.set(record.id, record);
  }
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly receipts = new Map<string, StoredReceipt>();
  private readonly drafts = new Map<string, DraftRecord>();

  async findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
    return this.receipts.get(idempotencyKey);
  }

  async saveReceipt(idempotencyKey: string, receipt: StoredReceipt): Promise<void> {
    if (this.receipts.has(idempotencyKey)) return;
    this.receipts.set(idempotencyKey, receipt);
  }

  async insertDraft(record: DraftRecord): Promise<void> {
    this.drafts.set(record.draftId, record);
  }

  async findDraft(draftId: string): Promise<DraftRecord | undefined> {
    return this.drafts.get(draftId);
  }

  get draftCount(): number {
    return this.drafts.size;
  }

  get receiptCount(): number {
    return this.receipts.size;
  }
}

export interface HandlerDeps {
  readonly drafts: DraftRepo;
  readonly definitions: DefinitionRepo;
  readonly now: () => Date;
  readonly newId: () => string;
  readonly digest: (value: unknown) => string;
}

export interface InMemoryDeps extends HandlerDeps {
  readonly drafts: InMemoryDraftRepo;
  readonly definitions: InMemoryDefinitionRepo;
  seedDefinition(record: DefinitionRecord): void;
}

export function createInMemoryDeps(seed: readonly DefinitionRecord[] = []): InMemoryDeps {
  const definitions = new InMemoryDefinitionRepo(seed);
  const drafts = new InMemoryDraftRepo();
  return {
    definitions,
    drafts,
    now: () => new Date(),
    newId: () => randomUUID(),
    digest: sha256Hex,
    seedDefinition(record: DefinitionRecord): void {
      definitions.put(record);
    },
  };
}

/* ---------- service ---------- */

export async function executeCreateDraft(
  deps: HandlerDeps,
  request: CreateDraftRequest,
): Promise<CreateDraftResponse> {
  const requestDigest = deps.digest(request);
  const stored = await deps.drafts.findReceipt(request.idempotencyKey);

  if (stored !== undefined) {
    if (stored.requestDigest !== requestDigest) {
      throw new RuleCommandError(
        'IDEMPOTENCY_CONFLICT',
        `idempotencyKey "${request.idempotencyKey}" already used with a different request body`,
        409,
        { idempotencyKey: request.idempotencyKey },
      );
    }
    return { ...stored.response, receipt: { ...stored.response.receipt, replayed: true } };
  }

  const definitionId = request.payload.definition.id;
  const definition = await deps.definitions.get(definitionId);
  if (definition === undefined) {
    throw new RuleCommandError('NOT_FOUND', `definition "${definitionId}" not found`, 404, { definitionId });
  }
  if (definition.version !== request.payload.definition.expectedVersion) {
    throw new RuleCommandError('VERSION_CONFLICT', `definition "${definitionId}" version mismatch`, 409, {
      definitionId,
      expected: request.payload.definition.expectedVersion,
      actual: definition.version,
    });
  }

  const draftId = deps.newId();
  const draftRevisionId = deps.newId();
  const receiptId = deps.newId();
  const draftVersion = '1';
  const contentDigest = deps.digest(request.payload);
  const completedAt = deps.now().toISOString();

  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      resultKind: RESULT_KIND,
      completedAt,
      replayed: false,
      affectedObjects: [
        {
          objectType: 'domain_draft',
          objectId: draftId,
          revisionRef: { kind: CAS_KIND, committedVersion: draftVersion },
        },
      ],
    },
    result: {
      draftId,
      draftVersion,
      draftRevisionId,
      contentDigest,
      draftType: DRAFT_TYPE,
      state: 'draft',
    },
  };

  await deps.drafts.insertDraft({
    draftId,
    draftVersion,
    draftRevisionId,
    contentDigest,
    idempotencyKey: request.idempotencyKey,
    businessDate: request.businessDate,
    createdAt: completedAt,
  });
  await deps.drafts.saveReceipt(request.idempotencyKey, { requestDigest, response });

  return response;
}

/* ---------- handler ---------- */

export type CreateDraftHandler = (raw: unknown) => Promise<CreateDraftResponse>;

export function createDraftHandler(deps: HandlerDeps): CreateDraftHandler {
  return async (raw: unknown): Promise<CreateDraftResponse> => {
    const request = parseRequest(raw);
    return executeCreateDraft(deps, request);
  };
}

export interface SafeHandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;
}

export interface SafeHandlerResult {
  readonly ok: boolean;
  readonly response?: CreateDraftResponse;
  readonly error?: SafeHandlerError;
}

export async function runCreateDraft(deps: HandlerDeps, raw: unknown): Promise<SafeHandlerResult> {
  try {
    return { ok: true, response: await createDraftHandler(deps)(raw) };
  } catch (error) {
    if (error instanceof RuleCommandError) {
      return {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          httpStatus: error.httpStatus,
          ...(error.details === undefined ? {} : { details: error.details }),
        },
      };
    }
    const message = error instanceof Error ? error.message : 'unknown error';
    return { ok: false, error: { code: 'INTERNAL', message, httpStatus: 500 } };
  }
}
