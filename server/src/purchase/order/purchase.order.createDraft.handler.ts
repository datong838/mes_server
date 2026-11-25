import { randomUUID } from 'node:crypto';

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'DEPENDENCY_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly details: string[];

  constructor(code: ErrorCode, message: string, details: string[] = []) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export interface ObjectRef {
  id: string;
  expectedVersion: number;
}

export interface Quantity {
  value: string;
  uomId: string;
}

export interface CreateDraftLine {
  clientLineKey: string;
  approvedRequestLine: ObjectRef;
  item: ObjectRef;
  quantity: Quantity;
}

export interface CreateDraftPayload {
  legalEntity: ObjectRef;
  site: ObjectRef;
  supplier: ObjectRef;
  orderedOn: string;
  currencyCode: string;
  lines: CreateDraftLine[];
}

export interface CreateDraftRequest {
  schemaVersion: 'u21-core.1';
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef: string;
  dependencySnapshotId: string;
  payload: CreateDraftPayload;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface Receipt {
  receiptId: string;
  commandCode: 'purchase.order.createDraft';
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftResult {
  draftId: string;
  draftVersion: number;
  state: 'draft';
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: Receipt;
  result: CreateDraftResult;
}

export interface HandlerFailure {
  code: ErrorCode;
  message: string;
  details: string[];
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerFailure };

export interface StoredCommand {
  idempotencyKey: string;
  fingerprint: string;
  response: CreateDraftResponse;
}

export interface PurchaseOrderDraftRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<StoredCommand | undefined>;
  save(record: StoredCommand): Promise<void>;
}

export class InMemoryPurchaseOrderDraftRepo implements PurchaseOrderDraftRepo {
  private readonly records = new Map<string, StoredCommand>();

  async findByIdempotencyKey(idempotencyKey: string): Promise<StoredCommand | undefined> {
    return this.records.get(idempotencyKey);
  }

  async save(record: StoredCommand): Promise<void> {
    this.records.set(record.idempotencyKey, record);
  }
}

export function createInMemoryPurchaseOrderDraftRepo(): PurchaseOrderDraftRepo {
  return new InMemoryPurchaseOrderDraftRepo();
}

export interface HandlerDependencies {
  repo?: PurchaseOrderDraftRepo;
  clock?: () => Date;
  idGenerator?: () => string;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalize(entry)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort((left, right) => left.localeCompare(right))
    .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
  return `{${entries.join(',')}}`;
}

export class PurchaseOrderCreateDraftService {
  constructor(
    private readonly repo: PurchaseOrderDraftRepo,
    private readonly clock: () => Date,
    private readonly idGenerator: () => string,
  ) {}

  async execute(request: CreateDraftRequest): Promise<CreateDraftResponse> {
    const fingerprint = canonicalize(request);
    const existing = await this.repo.findByIdempotencyKey(request.idempotencyKey);

    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new DomainError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey has already been used with a different request payload',
          [`idempotencyKey=${request.idempotencyKey}`],
        );
      }
      return {
        ...existing.response,
        receipt: { ...existing.response.receipt, replayed: true },
      };
    }

    const draftId = this.idGenerator();
    const receiptId = this.idGenerator();
    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: 'purchase.order.createDraft',
        idempotencyKey: request.idempotencyKey,
        resultKind: 'draft',
        completedAt: this.clock().toISOString(),
        replayed: false,
        affectedObjects: [
          { objectType: 'purchase.order', objectId: draftId, version: 1 },
        ],
      },
      result: {
        draftId,
        draftVersion: 1,
        state: 'draft',
      },
    };

    await this.repo.save({
      idempotencyKey: request.idempotencyKey,
      fingerprint,
      response,
    });

    return response;
  }
}

export class PurchaseOrderCreateDraftHandler {
  private readonly service: PurchaseOrderCreateDraftService;

  constructor(dependencies: HandlerDependencies = {}) {
    const repo = dependencies.repo ?? createInMemoryPurchaseOrderDraftRepo();
    const clock = dependencies.clock ?? (() => new Date());
    const idGenerator = dependencies.idGenerator ?? randomUUID;
    this.service = new PurchaseOrderCreateDraftService(repo, clock, idGenerator);
  }

  async handle(input: unknown): Promise<HandlerResult<CreateDraftResponse>> {
    const validation = validateCreateDraftRequest(input);
    if (!validation.ok) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: 'request validation failed',
          details: validation.errors,
        },
      };
    }

    try {
      const value = await this.service.execute(validation.value);
      return { ok: true, value };
    } catch (error: unknown) {
      if (error instanceof DomainError) {
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            details: error.details,
          },
        };
      }
      const message = error instanceof Error ? error.message : 'unknown error';
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'unexpected error while creating purchase order draft',
          details: [message],
        },
      };
    }
  }
}

export function createPurchaseOrderCreateDraftHandler(
  dependencies: HandlerDependencies = {},
): PurchaseOrderCreateDraftHandler {
  return new PurchaseOrderCreateDraftHandler(dependencies);
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const QUANTITY_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkUnknownKeys(
  value: Record<string, unknown>,
  allowedKeys: readonly string[],
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowedKeys.includes(key)) {
      errors.push(`${path}.${key} is not allowed`);
    }
  }
}

function readString(
  value: unknown,
  path: string,
  minLength: number,
  maxLength: number,
  errors: string[],
): string {
  if (typeof value !== 'string') {
    errors.push(`${path} must be a string`);
    return '';
  }
  if (value.length < minLength || value.length > maxLength) {
    errors.push(`${path} length must be between ${minLength} and ${maxLength}`);
  }
  return value;
}

function readUuid(value: unknown, path: string, errors: string[]): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    errors.push(`${path} must be a UUID`);
    return '';
  }
  return value;
}

function readDate(value: unknown, path: string, errors: string[]): string {
  if (typeof value !== 'string') {
    errors.push(`${path} must be a date string`);
    return '';
  }
  const match = DATE_PATTERN.exec(value);
  if (match === null) {
    errors.push(`${path} must use YYYY-MM-DD format`);
    return value;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    errors.push(`${path} must be a real calendar date`);
  }
  return value;
}

function readInteger(
  value: unknown,
  path: string,
  minimum: number,
  errors: string[],
): number {
  if (typeof value !== 'number') {
    errors.push(`${path} must be an integer greater than or equal to ${minimum}`);
    return minimum;
  }
  if (!Number.isInteger(value) || value < minimum) {
    errors.push(`${path} must be an integer greater than or equal to ${minimum}`);
    return minimum;
  }
  return value;
}

function readObjectRef(value: unknown, path: string, errors: string[]): ObjectRef {
  if (!isPlainObject(value)) {
    errors.push(`${path} must be an object`);
    return { id: '', expectedVersion: 1 };
  }
  checkUnknownKeys(value, ['id', 'expectedVersion'], path, errors);
  const id = readUuid(value.id, `${path}.id`, errors);
  const expectedVersion = readInteger(
    value.expectedVersion,
    `${path}.expectedVersion`,
    1,
    errors,
  );
  return { id, expectedVersion };
}

function readCurrency(value: unknown, path: string, errors: string[]): string {
  if (typeof value !== 'string' || !CURRENCY_PATTERN.test(value)) {
    errors.push(`${path} must be a three-letter uppercase currency code`);
    return typeof value === 'string' ? value : '';
  }
  return value;
}

function readQuantity(value: unknown, path: string, errors: string[]): Quantity {
  if (!isPlainObject(value)) {
    errors.push(`${path} must be an object`);
    return { value: '', uomId: '' };
  }
  checkUnknownKeys(value, ['value', 'uomId'], path, errors);

  const rawValue = value.value;
  let quantityValue = '';
  if (typeof rawValue !== 'string' || !QUANTITY_PATTERN.test(rawValue)) {
    errors.push(`${path}.value must be a decimal string with at most 6 fractional digits`);
  } else {
    quantityValue = rawValue;
    if (!(Number(rawValue) > 0)) {
      errors.push(`${path}.value must be greater than 0`);
    }
  }

  const uomId = readUuid(value.uomId, `${path}.uomId`, errors);
  return { value: quantityValue, uomId };
}

function readLines(value: unknown, errors: string[]): CreateDraftLine[] {
  if (!Array.isArray(value)) {
    errors.push('payload.lines must be an array');
    return [];
  }
  if (value.length < 1 || value.length > 500) {
    errors.push('payload.lines must contain between 1 and 500 items');
  }

  const seenClientLineKeys = new Set<string>();
  const lines: CreateDraftLine[] = [];

  value.forEach((entry, index) => {
    const path = `payload.lines[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${path} must be an object`);
      lines.push({
        clientLineKey: '',
        approvedRequestLine: { id: '', expectedVersion: 1 },
        item: { id: '', expectedVersion: 1 },
        quantity: { value: '', uomId: '' },
      });
      return;
    }

    checkUnknownKeys(
      entry,
      ['clientLineKey', 'approvedRequestLine', 'item', 'quantity'],
      path,
      errors,
    );

    const clientLineKey = readString(
      entry.clientLineKey,
      `${path}.clientLineKey`,
      1,
      2000,
      errors,
    );
    if (clientLineKey !== '') {
      if (seenClientLineKeys.has(clientLineKey)) {
        errors.push(`${path}.clientLineKey must be unique within the request`);
      }
      seenClientLineKeys.add(clientLineKey);
    }

    lines.push({
      clientLineKey,
      approvedRequestLine: readObjectRef(
        entry.approvedRequestLine,
        `${path}.approvedRequestLine`,
        errors,
      ),
      item: readObjectRef(entry.item, `${path}.item`, errors),
      quantity: readQuantity(entry.quantity, `${path}.quantity`, errors),
    });
  });

  return lines;
}

function readPayload(value: unknown, errors: string[]): CreateDraftPayload {
  if (!isPlainObject(value)) {
    errors.push('payload must be an object');
    return {
      legalEntity: { id: '', expectedVersion: 1 },
      site: { id: '', expectedVersion: 1 },
      supplier: { id: '', expectedVersion: 1 },
      orderedOn: '',
      currencyCode: '',
      lines: [],
    };
  }

  checkUnknownKeys(
    value,
    ['legalEntity', 'site', 'supplier', 'orderedOn', 'currencyCode', 'lines'],
    'payload',
    errors,
  );

  return {
    legalEntity: readObjectRef(value.legalEntity, 'payload.legalEntity', errors),
    site: readObjectRef(value.site, 'payload.site', errors),
    supplier: readObjectRef(value.supplier, 'payload.supplier', errors),
    orderedOn: readDate(value.orderedOn, 'payload.orderedOn', errors),
    currencyCode: readCurrency(value.currencyCode, 'payload.currencyCode', errors),
    lines: readLines(value.lines, errors),
  };
}

export function validateCreateDraftRequest(
  input: unknown,
): ValidationResult<CreateDraftRequest> {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['request must be a JSON object'] };
  }

  const errors: string[] = [];
  checkUnknownKeys(
    input,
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
    errors,
  );

  if (input.schemaVersion !== 'u21-core.1') {
    errors.push('schemaVersion must be "u21-core.1"');
  }

  const idempotencyKey = readString(
    input.idempotencyKey,
    'idempotencyKey',
    1,
    128,
    errors,
  );
  const businessDate = readDate(input.businessDate, 'businessDate', errors);
  const reason = readString(input.reason, 'reason', 1, 2000, errors);
  const approvalRef = readUuid(input.approvalRef, 'approvalRef', errors);
  const dependencySnapshotId = readUuid(
    input.dependencySnapshotId,
    'dependencySnapshotId',
    errors,
  );
  const payload = readPayload(input.payload, errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      schemaVersion: 'u21-core.1',
      idempotencyKey,
      businessDate,
      reason,
      approvalRef,
      dependencySnapshotId,
      payload,
    },
  };
}
