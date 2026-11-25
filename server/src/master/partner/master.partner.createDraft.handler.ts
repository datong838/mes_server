import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'master.partner.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

export class MasterPartnerError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'MasterPartnerError';
  }
}

export interface PartnerFields {
  code: string;
  name: string;
  taxNo?: string;
  customerEnabled: boolean;
  supplierEnabled: boolean;
  subcontractorEnabled: boolean;
  currencyCode: string;
  paymentTermsDays: number;
}

export interface PartnerTarget {
  id: string;
  expectedVersion: number;
}

export interface PartnerDraftPayload {
  target?: PartnerTarget;
  fields: PartnerFields;
  sourceEvidenceRevisionIds: string[];
  policyRevisionId: string;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef?: string;
  dependencySnapshotId?: string;
  payload: PartnerDraftPayload;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftResult {
  draftId: string;
  draftVersion: number;
  changeKind: 'create' | 'amend';
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
  result: CreateDraftResult;
}

interface StringRule {
  min?: number;
  max?: number;
  pattern?: RegExp;
  uuid?: boolean;
  date?: boolean;
}

function invalid(message: string, path: string): MasterPartnerError {
  return new MasterPartnerError('INVALID_REQUEST', message, 400, { path });
}

function expectRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(`${path} must be an object`, path);
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw invalid(`${path}.${key} is not allowed`, `${path}.${key}`);
    }
  }
}

function isValidDate(value: string): boolean {
  if (!DATE_RE.test(value)) {
    return false;
  }
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function readStringField(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  rule: StringRule,
  required: boolean,
): string | undefined {
  const raw = obj[key];
  if (raw === undefined) {
    if (required) {
      throw invalid(`${path} is required`, path);
    }
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw invalid(`${path} must be a string`, path);
  }
  if (rule.min !== undefined && raw.length < rule.min) {
    throw invalid(`${path} length must be at least ${rule.min}`, path);
  }
  if (rule.max !== undefined && raw.length > rule.max) {
    throw invalid(`${path} length must be at most ${rule.max}`, path);
  }
  if (rule.pattern !== undefined && !rule.pattern.test(raw)) {
    throw invalid(`${path} has an invalid format`, path);
  }
  if (rule.uuid === true && !UUID_RE.test(raw)) {
    throw invalid(`${path} must be a uuid`, path);
  }
  if (rule.date === true && !isValidDate(raw)) {
    throw invalid(`${path} must be a valid date`, path);
  }
  return raw;
}

function readIntegerField(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  min: number,
  max: number,
  required: boolean,
): number | undefined {
  const raw = obj[key];
  if (raw === undefined) {
    if (required) {
      throw invalid(`${path} is required`, path);
    }
    return undefined;
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw invalid(`${path} must be an integer`, path);
  }
  if (raw < min) {
    throw invalid(`${path} must be at least ${min}`, path);
  }
  if (raw > max) {
    throw invalid(`${path} must be at most ${max}`, path);
  }
  return raw;
}

function readBooleanField(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  required: boolean,
): boolean | undefined {
  const raw = obj[key];
  if (raw === undefined) {
    if (required) {
      throw invalid(`${path} is required`, path);
    }
    return undefined;
  }
  if (typeof raw !== 'boolean') {
    throw invalid(`${path} must be a boolean`, path);
  }
  return raw;
}

function readUuidArray(
  value: unknown,
  path: string,
  minItems: number,
  maxItems: number,
): string[] {
  if (!Array.isArray(value)) {
    throw invalid(`${path} must be an array`, path);
  }
  if (value.length < minItems || value.length > maxItems) {
    throw invalid(`${path} length must be between ${minItems} and ${maxItems}`, path);
  }
  return value.map((item: unknown, index: number): string => {
    if (typeof item !== 'string' || !UUID_RE.test(item)) {
      throw invalid(`${path}[${index}] must be a uuid`, `${path}[${index}]`);
    }
    return item;
  });
}

export function parseCreateDraftRequest(input: unknown): CreateDraftRequest {
  const root = expectRecord(input, 'request');
  assertAllowedKeys(
    root,
    [
      'schemaVersion',
      'idempotencyKey',
      'businessDate',
      'reason',
      'approvalRef',
      'dependencySnapshotId',
      'payload',
    ],
    'request',
  );

  const schemaVersion = readStringField(root, 'schemaVersion', 'request.schemaVersion', {}, true);
  if (schemaVersion !== SCHEMA_VERSION) {
    throw invalid(`request.schemaVersion must be ${SCHEMA_VERSION}`, 'request.schemaVersion');
  }
  const idempotencyKey = readStringField(
    root,
    'idempotencyKey',
    'request.idempotencyKey',
    { min: 1, max: 128 },
    true,
  )!;
  const businessDate = readStringField(
    root,
    'businessDate',
    'request.businessDate',
    { date: true },
    true,
  )!;
  const reason = readStringField(root, 'reason', 'request.reason', { min: 1, max: 2000 }, true)!;
  const approvalRef = readStringField(
    root,
    'approvalRef',
    'request.approvalRef',
    { uuid: true },
    false,
  );
  const dependencySnapshotId = readStringField(
    root,
    'dependencySnapshotId',
    'request.dependencySnapshotId',
    { uuid: true },
    false,
  );

  const payload = expectRecord(root.payload, 'request.payload');
  assertAllowedKeys(
    payload,
    ['target', 'fields', 'sourceEvidenceRevisionIds', 'policyRevisionId'],
    'request.payload',
  );

  let target: PartnerTarget | undefined;
  if (payload.target !== undefined) {
    const targetObj = expectRecord(payload.target, 'request.payload.target');
    assertAllowedKeys(targetObj, ['id', 'expectedVersion'], 'request.payload.target');
    const id = readStringField(
      targetObj,
      'id',
      'request.payload.target.id',
      { uuid: true },
      true,
    )!;
    const expectedVersion = readIntegerField(
      targetObj,
      'expectedVersion',
      'request.payload.target.expectedVersion',
      1,
      Number.MAX_SAFE_INTEGER,
      true,
    )!;
    target = { id, expectedVersion };
  }

  const fieldsObj = expectRecord(payload.fields, 'request.payload.fields');
  assertAllowedKeys(
    fieldsObj,
    [
      'code',
      'name',
      'taxNo',
      'customerEnabled',
      'supplierEnabled',
      'subcontractorEnabled',
      'currencyCode',
      'paymentTermsDays',
    ],
    'request.payload.fields',
  );

  const code = readStringField(
    fieldsObj,
    'code',
    'request.payload.fields.code',
    { min: 1, max: 64 },
    true,
  )!;
  const name = readStringField(
    fieldsObj,
    'name',
    'request.payload.fields.name',
    { min: 1, max: 200 },
    true,
  )!;
  const taxNo = readStringField(
    fieldsObj,
    'taxNo',
    'request.payload.fields.taxNo',
    { min: 1, max: 64 },
    false,
  );
  const customerEnabled = readBooleanField(
    fieldsObj,
    'customerEnabled',
    'request.payload.fields.customerEnabled',
    true,
  )!;
  const supplierEnabled = readBooleanField(
    fieldsObj,
    'supplierEnabled',
    'request.payload.fields.supplierEnabled',
    true,
  )!;
  const subcontractorEnabled = readBooleanField(
    fieldsObj,
    'subcontractorEnabled',
    'request.payload.fields.subcontractorEnabled',
    true,
  )!;
  if (!customerEnabled && !supplierEnabled && !subcontractorEnabled) {
    throw invalid(
      'at least one partner role must be enabled',
      'request.payload.fields',
    );
  }
  const currencyCode = readStringField(
    fieldsObj,
    'currencyCode',
    'request.payload.fields.currencyCode',
    { pattern: CURRENCY_RE },
    true,
  )!;
  const paymentTermsDays = readIntegerField(
    fieldsObj,
    'paymentTermsDays',
    'request.payload.fields.paymentTermsDays',
    0,
    2147483647,
    true,
  )!;

  const fields: PartnerFields = {
    code,
    name,
    customerEnabled,
    supplierEnabled,
    subcontractorEnabled,
    currencyCode,
    paymentTermsDays,
  };
  if (taxNo !== undefined) {
    fields.taxNo = taxNo;
  }

  const sourceEvidenceRevisionIds = readUuidArray(
    payload.sourceEvidenceRevisionIds,
    'request.payload.sourceEvidenceRevisionIds',
    1,
    500,
  );
  const policyRevisionId = readStringField(
    payload,
    'policyRevisionId',
    'request.payload.policyRevisionId',
    { uuid: true },
    true,
  )!;

  const draftPayload: PartnerDraftPayload = {
    fields,
    sourceEvidenceRevisionIds,
    policyRevisionId,
  };
  if (target !== undefined) {
    draftPayload.target = target;
  }

  const request: CreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: draftPayload,
  };
  if (approvalRef !== undefined) {
    request.approvalRef = approvalRef;
  }
  if (dependencySnapshotId !== undefined) {
    request.dependencySnapshotId = dependencySnapshotId;
  }
  return request;
}

export interface StoredCommand {
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface PartnerDraftRepository {
  findByIdempotencyKey(key: string): StoredCommand | undefined;
  save(command: StoredCommand): void;
}

export class InMemoryPartnerDraftRepository implements PartnerDraftRepository {
  private readonly commands = new Map<string, StoredCommand>();

  findByIdempotencyKey(key: string): StoredCommand | undefined {
    return this.commands.get(key);
  }

  save(command: StoredCommand): void {
    this.commands.set(command.response.receipt.idempotencyKey, command);
  }
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item: unknown): string => stableSerialize(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((key: string): string => `${JSON.stringify(key)}:${stableSerialize(obj[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export class PartnerDraftService {
  constructor(
    private readonly repo: PartnerDraftRepository,
    private readonly clock: () => Date = () => new Date(),
    private readonly idFactory: () => string = randomUUID,
  ) {}

  execute(request: CreateDraftRequest): CreateDraftResponse {
    const fingerprint = stableSerialize(request);
    const existing = this.repo.findByIdempotencyKey(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new MasterPartnerError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey was already used with a different request payload',
          409,
          { idempotencyKey: request.idempotencyKey },
        );
      }
      return {
        status: existing.response.status,
        receipt: { ...existing.response.receipt, replayed: true },
        result: existing.response.result,
      };
    }

    const draftId = this.idFactory();
    const receiptId = this.idFactory();
    const changeKind: 'create' | 'amend' =
      request.payload.target === undefined ? 'create' : 'amend';
    const completedAt = this.clock().toISOString();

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
          {
            objectType: 'master.partner.draft',
            objectId: draftId,
            version: 1,
          },
        ],
      },
      result: {
        draftId,
        draftVersion: 1,
        changeKind,
      },
    };

    this.repo.save({ fingerprint, response });
    return response;
  }
}

export interface CreateDraftHandlerDeps {
  repo?: PartnerDraftRepository;
  clock?: () => Date;
  idFactory?: () => string;
}

export interface MasterPartnerCreateDraftHandler {
  readonly commandCode: typeof COMMAND_CODE;
  execute(input: unknown): CreateDraftResponse;
}

export function createPartnerCreateDraftHandler(
  deps: CreateDraftHandlerDeps = {},
): MasterPartnerCreateDraftHandler {
  const service = new PartnerDraftService(
    deps.repo ?? new InMemoryPartnerDraftRepository(),
    deps.clock ?? (() => new Date()),
    deps.idFactory ?? randomUUID,
  );

  return {
    commandCode: COMMAND_CODE,
    execute(input: unknown): CreateDraftResponse {
      const request = parseCreateDraftRequest(input);
      return service.execute(request);
    },
  };
}

export const handler = createPartnerCreateDraftHandler();

export function handleMasterPartnerCreateDraft(input: unknown): CreateDraftResponse {
  return handler.execute(input);
}
