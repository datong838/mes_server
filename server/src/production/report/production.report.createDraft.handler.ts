/**
 * production.report.createDraft
 *
 * API    : production.report.createDraft (module M-production, domain production)
 * Kind   : command -> domain draft (no ledger posting, no formal transition)
 * Contract: cloud/contracts/schemas/production.report.createDraft.{request,response}.schema.json
 *
 * Layers (co-located per task card):
 *   - handler : input validation + orchestration
 *   - service : draft creation / idempotent replay
 *   - repo    : command ledger + object version store (in-memory reference impl)
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'production.report.createDraft' as const;
export type CommandCode = typeof COMMAND_CODE;

export type DraftQualityStatus = 'good' | 'scrap' | 'rework' | 'hold';
const QUALITY_STATUSES: readonly string[] = ['good', 'scrap', 'rework', 'hold'];

const MAX_OUTPUT_LINES = 500;

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DECIMAL_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const ZERO_DECIMAL_RE = /^0(?:\.0+)?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/* ------------------------------------------------------------------ */
/* errors                                                              */
/* ------------------------------------------------------------------ */

export type CreateDraftErrorCode =
  | 'VALIDATION_ERROR'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export class ProductionReportError extends Error {
  readonly code: CreateDraftErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: CreateDraftErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ProductionReportError';
    this.code = code;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ */
/* contract shapes                                                     */
/* ------------------------------------------------------------------ */

export interface ParsedOutputLine {
  clientLineKey: string;
  lotId: string;
  output: { value: string; uomId: string };
  pieceCount?: number | undefined;
  weightKg?: string | undefined;
  lengthMm?: string | undefined;
  qualityStatus?: DraftQualityStatus | undefined;
}

export interface ParsedCreateDraftRequest {
  schemaVersion: string;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef: string;
  dependencySnapshotId: string;
  payload: {
    site: { id: string; expectedVersion: number };
    body: {
      workOperation: { id: string; expectedVersion: number };
      equipmentId?: string | undefined;
      teamId?: string | undefined;
      shiftId?: string | undefined;
      occurredAt: string;
      outputs: ParsedOutputLine[];
    };
  };
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface CommandReceipt {
  receiptId: string;
  commandCode: CommandCode;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface DraftResult {
  draftId: string;
  draftVersion: number;
  state: 'draft';
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CommandReceipt;
  result: DraftResult;
}

/* ------------------------------------------------------------------ */
/* primitive guards                                                    */
/* ------------------------------------------------------------------ */

interface FieldIssue {
  path: string;
  message: string;
}

interface StringRule {
  minLength?: number;
  maxLength?: number;
  pattern?: RegExp;
  patternMessage?: string;
  notPattern?: RegExp;
  notPatternMessage?: string;
  format?: 'uuid' | 'date' | 'date-time';
  constValue?: string;
}

interface IntRule {
  minimum?: number;
  maximum?: number;
}

function fail(issues: FieldIssue[], path: string, message: string): void {
  issues.push({ path, message });
}

function asObject(
  value: unknown,
  path: string,
  issues: FieldIssue[],
  allowed: readonly string[],
): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(issues, path, 'must be an object');
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      fail(issues, `${path}.${key}`, 'is not an allowed property');
    }
  }
  return record;
}

function isValidBusinessDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function isValidDateTime(value: string): boolean {
  if (DATE_TIME_RE.exec(value) === null) return false;
  return !Number.isNaN(Date.parse(value));
}

function readString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  issues: FieldIssue[],
  rule: StringRule = {},
  required = true,
): string | undefined {
  const raw = obj[key];
  if (raw === undefined || raw === null) {
    if (required) fail(issues, path, 'is required');
    return undefined;
  }
  if (typeof raw !== 'string') {
    fail(issues, path, 'must be a string');
    return undefined;
  }
  if (rule.constValue !== undefined && raw !== rule.constValue) {
    fail(issues, path, `must be "${rule.constValue}"`);
    return undefined;
  }
  if (rule.minLength !== undefined && raw.length < rule.minLength) {
    fail(issues, path, `must contain at least ${rule.minLength} characters`);
    return undefined;
  }
  if (rule.maxLength !== undefined && raw.length > rule.maxLength) {
    fail(issues, path, `must contain at most ${rule.maxLength} characters`);
    return undefined;
  }
  if (rule.pattern !== undefined && !rule.pattern.test(raw)) {
    fail(issues, path, rule.patternMessage ?? 'has an invalid format');
    return undefined;
  }
  if (rule.notPattern !== undefined && rule.notPattern.test(raw)) {
    fail(issues, path, rule.notPatternMessage ?? 'has an invalid value');
    return undefined;
  }
  if (rule.format === 'uuid' && !UUID_RE.test(raw)) {
    fail(issues, path, 'must be a uuid');
    return undefined;
  }
  if (rule.format === 'date' && !isValidBusinessDate(raw)) {
    fail(issues, path, 'must be a calendar date (YYYY-MM-DD)');
    return undefined;
  }
  if (rule.format === 'date-time' && !isValidDateTime(raw)) {
    fail(issues, path, 'must be an RFC3339 date-time with an explicit offset');
    return undefined;
  }
  return raw;
}

function readInt(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  issues: FieldIssue[],
  rule: IntRule = {},
  required = true,
): number | undefined {
  const raw = obj[key];
  if (raw === undefined || raw === null) {
    if (required) fail(issues, path, 'is required');
    return undefined;
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    fail(issues, path, 'must be an integer');
    return undefined;
  }
  if (rule.minimum !== undefined && raw < rule.minimum) {
    fail(issues, path, `must be greater than or equal to ${rule.minimum}`);
    return undefined;
  }
  if (rule.maximum !== undefined && raw > rule.maximum) {
    fail(issues, path, `must be less than or equal to ${rule.maximum}`);
    return undefined;
  }
  return raw;
}

function readDecimal(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  issues: FieldIssue[],
  rule: { allowZero?: boolean } = {},
  required = true,
): string | undefined {
  const raw = obj[key];
  if (raw === undefined || raw === null) {
    if (required) fail(issues, path, 'is required');
    return undefined;
  }
  if (typeof raw !== 'string') {
    fail(issues, path, 'must be a decimal string');
    return undefined;
  }
  if (!DECIMAL_RE.test(raw)) {
    fail(issues, path, 'must be a non-negative numeric(20,6) string');
    return undefined;
  }
  if (rule.allowZero === false && ZERO_DECIMAL_RE.test(raw)) {
    fail(issues, path, 'must be greater than zero');
    return undefined;
  }
  return raw;
}

function requireParsed<T>(value: T | undefined, path: string): T {
  if (value === undefined) {
    throw new ProductionReportError('INTERNAL_ERROR', `validated field missing: ${path}`, { path });
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* validation (handler layer, step 1)                                  */
/* ------------------------------------------------------------------ */

export function parseCreateDraftRequest(input: unknown): ParsedCreateDraftRequest {
  const issues: FieldIssue[] = [];

  const root = asObject(input, 'request', issues, [
    'schemaVersion',
    'idempotencyKey',
    'businessDate',
    'reason',
    'approvalRef',
    'dependencySnapshotId',
    'payload',
  ]);
  if (root === undefined) {
    throw new ProductionReportError('VALIDATION_ERROR', 'request body must be a JSON object', { issues });
  }

  const schemaVersion = readString(root, 'schemaVersion', 'schemaVersion', issues, {
    constValue: 'u21-core.1',
  });
  const idempotencyKey = readString(root, 'idempotencyKey', 'idempotencyKey', issues, {
    minLength: 1,
    maxLength: 128,
  });
  const businessDate = readString(root, 'businessDate', 'businessDate', issues, { format: 'date' });
  const reason = readString(root, 'reason', 'reason', issues, { minLength: 1, maxLength: 2000 });
  const approvalRef = readString(root, 'approvalRef', 'approvalRef', issues, { format: 'uuid' });
  const dependencySnapshotId = readString(
    root,
    'dependencySnapshotId',
    'dependencySnapshotId',
    issues,
    { format: 'uuid' },
  );

  let payloadObj: Record<string, unknown> | undefined;
  const payloadRaw = root['payload'];
  if (payloadRaw === undefined || payloadRaw === null) {
    fail(issues, 'payload', 'is required');
  } else {
    payloadObj = asObject(payloadRaw, 'payload', issues, ['site', 'body']);
  }

  let siteObj: Record<string, unknown> | undefined;
  let bodyObj: Record<string, unknown> | undefined;
  if (payloadObj !== undefined) {
    const siteRaw = payloadObj['site'];
    if (siteRaw === undefined || siteRaw === null) {
      fail(issues, 'payload.site', 'is required');
    } else {
      siteObj = asObject(siteRaw, 'payload.site', issues, ['id', 'expectedVersion']);
    }

    const bodyRaw = payloadObj['body'];
    if (bodyRaw === undefined || bodyRaw === null) {
      fail(issues, 'payload.body', 'is required');
    } else {
      bodyObj = asObject(bodyRaw, 'payload.body', issues, [
        'workOperation',
        'equipmentId',
        'teamId',
        'shiftId',
        'occurredAt',
        'outputs',
      ]);
    }
  }

  const siteId =
    siteObj === undefined
      ? undefined
      : readString(siteObj, 'id', 'payload.site.id', issues, { format: 'uuid' });
  const siteExpectedVersion =
    siteObj === undefined
      ? undefined
      : readInt(siteObj, 'expectedVersion', 'payload.site.expectedVersion', issues, { minimum: 1 });

  let workOperationObj: Record<string, unknown> | undefined;
  if (bodyObj !== undefined) {
    const woRaw = bodyObj['workOperation'];
    if (woRaw === undefined || woRaw === null) {
      fail(issues, 'payload.body.workOperation', 'is required');
    } else {
      workOperationObj = asObject(woRaw, 'payload.body.workOperation', issues, ['id', 'expectedVersion']);
    }
  }

  const workOperationId =
    workOperationObj === undefined
      ? undefined
      : readString(workOperationObj, 'id', 'payload.body.workOperation.id', issues, { format: 'uuid' });
  const workOperationExpectedVersion =
    workOperationObj === undefined
      ? undefined
      : readInt(workOperationObj, 'expectedVersion', 'payload.body.workOperation.expectedVersion', issues, {
          minimum: 1,
        });

  const equipmentId =
    bodyObj === undefined
      ? undefined
      : readString(bodyObj, 'equipmentId', 'payload.body.equipmentId', issues, { format: 'uuid' }, false);
  const teamId =
    bodyObj === undefined
      ? undefined
      : readString(bodyObj, 'teamId', 'payload.body.teamId', issues, { format: 'uuid' }, false);
  const shiftId =
    bodyObj === undefined
      ? undefined
      : readString(bodyObj, 'shiftId', 'payload.body.shiftId', issues, { format: 'uuid' }, false);
  const occurredAt =
    bodyObj === undefined
      ? undefined
      : readString(bodyObj, 'occurredAt', 'payload.body.occurredAt', issues, { format: 'date-time' });

  let outputLines: ParsedOutputLine[] | undefined;
  if (bodyObj !== undefined) {
    const outputsRaw = bodyObj['outputs'];
    if (outputsRaw === undefined || outputsRaw === null) {
      fail(issues, 'payload.body.outputs', 'is required');
    } else if (!Array.isArray(outputsRaw)) {
      fail(issues, 'payload.body.outputs', 'must be an array');
    } else if (outputsRaw.length > MAX_OUTPUT_LINES) {
      fail(issues, 'payload.body.outputs', `must contain at most ${MAX_OUTPUT_LINES} items`);
    } else {
      const parsedLines: ParsedOutputLine[] = [];
      const seenKeys = new Set<string>();
      outputsRaw.forEach((item, index) => {
        const itemPath = `payload.body.outputs[${index}]`;
        const itemObj = asObject(item, itemPath, issues, [
          'clientLineKey',
          'lotId',
          'output',
          'pieceCount',
          'weightKg',
          'lengthMm',
          'qualityStatus',
        ]);
        if (itemObj === undefined) return;

        const clientLineKey = readString(itemObj, 'clientLineKey', `${itemPath}.clientLineKey`, issues, {
          minLength: 1,
          maxLength: 128,
        });
        const lotId = readString(itemObj, 'lotId', `${itemPath}.lotId`, issues, { format: 'uuid' });

        let outputObj: Record<string, unknown> | undefined;
        const outputRaw = itemObj['output'];
        if (outputRaw === undefined || outputRaw === null) {
          fail(issues, `${itemPath}.output`, 'is required');
        } else {
          outputObj = asObject(outputRaw, `${itemPath}.output`, issues, ['value', 'uomId']);
        }
        const value =
          outputObj === undefined
            ? undefined
            : readDecimal(outputObj, 'value', `${itemPath}.output.value`, issues, { allowZero: false });
        const uomId =
          outputObj === undefined
            ? undefined
            : readString(outputObj, 'uomId', `${itemPath}.output.uomId`, issues, { format: 'uuid' });

        const pieceCount = readInt(itemObj, 'pieceCount', `${itemPath}.pieceCount`, issues, { minimum: 0 }, false);
        const weightKg = readDecimal(itemObj, 'weightKg', `${itemPath}.weightKg`, issues, {}, false);
        const lengthMm = readDecimal(itemObj, 'lengthMm', `${itemPath}.lengthMm`, issues, {}, false);
        const qualityStatus = readString(
          itemObj,
          'qualityStatus',
          `${itemPath}.qualityStatus`,
          issues,
          {},
          false,
        );
        if (qualityStatus !== undefined && !QUALITY_STATUSES.includes(qualityStatus)) {
          fail(issues, `${itemPath}.qualityStatus`, `must be one of: ${QUALITY_STATUSES.join(', ')}`);
        }

        if (clientLineKey !== undefined) {
          if (seenKeys.has(clientLineKey)) {
            fail(issues, `${itemPath}.clientLineKey`, 'must be unique within the command');
          }
          seenKeys.add(clientLineKey);
        }

        if (
          clientLineKey === undefined ||
          lotId === undefined ||
          value === undefined ||
          uomId === undefined
        ) {
          return;
        }

        parsedLines.push({
          clientLineKey,
          lotId,
          output: { value, uomId },
          pieceCount,
          weightKg,
          lengthMm,
          qualityStatus:
            qualityStatus === undefined ? undefined : (qualityStatus as DraftQualityStatus),
        });
      });
      outputLines = parsedLines;
    }
  }

  if (issues.length > 0) {
    throw new ProductionReportError('VALIDATION_ERROR', 'request failed schema validation', { issues });
  }

  const body: ParsedCreateDraftRequest['payload']['body'] = {
    workOperation: {
      id: requireParsed(workOperationId, 'payload.body.workOperation.id'),
      expectedVersion: requireParsed(
        workOperationExpectedVersion,
        'payload.body.workOperation.expectedVersion',
      ),
    },
    equipmentId,
    teamId,
    shiftId,
    occurredAt: requireParsed(occurredAt, 'payload.body.occurredAt'),
    outputs: requireParsed(outputLines, 'payload.body.outputs'),
  };

  return {
    schemaVersion: requireParsed(schemaVersion, 'schemaVersion'),
    idempotencyKey: requireParsed(idempotencyKey, 'idempotencyKey'),
    businessDate: requireParsed(businessDate, 'businessDate'),
    reason: requireParsed(reason, 'reason'),
    approvalRef: requireParsed(approvalRef, 'approvalRef'),
    dependencySnapshotId: requireParsed(dependencySnapshotId, 'dependencySnapshotId'),
    payload: {
      site: {
        id: requireParsed(siteId, 'payload.site.id'),
        expectedVersion: requireParsed(siteExpectedVersion, 'payload.site.expectedVersion'),
      },
      body,
    },
  };
}

/* ------------------------------------------------------------------ */
/* fingerprint (idempotency payload identity)                          */
/* ------------------------------------------------------------------ */

function canonicalize(value: unknown): string {
  if (value === undefined || value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalize(entry)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function fingerprintOf(input: unknown): string {
  return createHash('sha256').update(canonicalize(input), 'utf8').digest('hex');
}

/* ------------------------------------------------------------------ */
/* repo layer                                                          */
/* ------------------------------------------------------------------ */

export interface StoredCommand {
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly response: CreateDraftResponse;
}

export class DuplicateCommandError extends Error {
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string) {
    super(`command already recorded for idempotencyKey ${idempotencyKey}`);
    this.name = 'DuplicateCommandError';
    this.idempotencyKey = idempotencyKey;
  }
}

export interface DraftRepository {
  findCommand(idempotencyKey: string): Promise<StoredCommand | undefined>;
  saveCommand(command: StoredCommand): Promise<void>;
  getObjectVersion(objectType: string, objectId: string): Promise<number | undefined>;
  setObjectVersion(objectType: string, objectId: string, version: number): Promise<void>;
}

export class InMemoryDraftRepository implements DraftRepository {
  private readonly commands = new Map<string, StoredCommand>();
  private readonly versions = new Map<string, number>();

  private static versionKey(objectType: string, objectId: string): string {
    return `${objectType}:${objectId}`;
  }

  async findCommand(idempotencyKey: string): Promise<StoredCommand | undefined> {
    return this.commands.get(idempotencyKey);
  }

  async saveCommand(command: StoredCommand): Promise<void> {
    if (this.commands.has(command.idempotencyKey)) {
      throw new DuplicateCommandError(command.idempotencyKey);
    }
    this.commands.set(command.idempotencyKey, command);
  }

  async getObjectVersion(objectType: string, objectId: string): Promise<number | undefined> {
    return this.versions.get(InMemoryDraftRepository.versionKey(objectType, objectId));
  }

  async setObjectVersion(objectType: string, objectId: string, version: number): Promise<void> {
    this.versions.set(InMemoryDraftRepository.versionKey(objectType, objectId), version);
  }

  get size(): number {
    return this.commands.size;
  }
}

/* ------------------------------------------------------------------ */
/* service + handler layer                                             */
/* ------------------------------------------------------------------ */

export interface CreateDraftDeps {
  repo: DraftRepository;
  now?: () => Date;
  newId?: () => string;
}

export type CreateDraftHandler = (input: unknown) => Promise<CreateDraftResponse>;

function replayCommand(
  stored: StoredCommand,
  fingerprint: string,
  idempotencyKey: string,
): CreateDraftResponse {
  if (stored.fingerprint !== fingerprint) {
    throw new ProductionReportError(
      'IDEMPOTENCY_KEY_REUSED',
      `idempotencyKey ${idempotencyKey} was already used with a different payload`,
      { idempotencyKey },
    );
  }
  return {
    status: 'completed',
    receipt: {
      ...stored.response.receipt,
      replayed: true,
      affectedObjects: stored.response.receipt.affectedObjects.map((object) => ({ ...object })),
    },
    result: { ...stored.response.result },
  };
}

export function createCreateDraftHandler(deps: CreateDraftDeps): CreateDraftHandler {
  const now = deps.now ?? ((): Date => new Date());
  const newId = deps.newId ?? ((): string => randomUUID());

  return async function handleCreateDraft(input: unknown): Promise<CreateDraftResponse> {
    // 1. handler layer: validation
    const request = parseCreateDraftRequest(input);
    const fingerprint = fingerprintOf(input);

    // 2. idempotency fast path
    const existing = await deps.repo.findCommand(request.idempotencyKey);
    if (existing !== undefined) {
      return replayCommand(existing, fingerprint, request.idempotencyKey);
    }

    // 3. optimistic concurrency pre-check (draft does not consume versions)
    const siteVersion = (await deps.repo.getObjectVersion('site', request.payload.site.id)) ?? 1;
    if (siteVersion !== request.payload.site.expectedVersion) {
      throw new ProductionReportError(
        'VERSION_CONFLICT',
        `site ${request.payload.site.id} is at version ${siteVersion}, expected ${request.payload.site.expectedVersion}`,
        { objectType: 'site', objectId: request.payload.site.id, expectedVersion: request.payload.site.expectedVersion, currentVersion: siteVersion },
      );
    }

    const workOperation = request.payload.body.workOperation;
    const workOperationVersion = (await deps.repo.getObjectVersion('work_operation', workOperation.id)) ?? 1;
    if (workOperationVersion !== workOperation.expectedVersion) {
      throw new ProductionReportError(
        'VERSION_CONFLICT',
        `workOperation ${workOperation.id} is at version ${workOperationVersion}, expected ${workOperation.expectedVersion}`,
        { objectType: 'work_operation', objectId: workOperation.id, expectedVersion: workOperation.expectedVersion, currentVersion: workOperationVersion },
      );
    }

    // 4. service layer: build the draft (no posting, no formal transition)
    const draftId = newId();
    const receiptId = newId();
    const completedAt = now().toISOString();

    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: 'draft',
        completedAt,
        replayed: false,
        affectedObjects: [
          { objectType: 'production.report.draft', objectId: draftId, version: 1 },
          { objectType: 'work_operation', objectId: workOperation.id, version: workOperationVersion },
        ],
      },
      result: { draftId, draftVersion: 1, state: 'draft' },
    };

    // 5. repo layer: persist the command receipt atomically
    try {
      await deps.repo.saveCommand({
        idempotencyKey: request.idempotencyKey,
        fingerprint,
        response,
      });
    } catch (error) {
      if (error instanceof DuplicateCommandError) {
        const stored = await deps.repo.findCommand(request.idempotencyKey);
        if (stored !== undefined) {
          return replayCommand(stored, fingerprint, request.idempotencyKey);
        }
      }
      throw error;
    }

    return response;
  };
}

export const defaultRepository = new InMemoryDraftRepository();

export const createDraftHandler: CreateDraftHandler = createCreateDraftHandler({
  repo: defaultRepository,
});
