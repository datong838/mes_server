import { createHash } from 'node:crypto';

export type ChangeKind = 'create' | 'update' | 'delete';

export interface PreviewChangeRequest {
  readonly entity: string;
  readonly entityId: string;
  readonly kind: ChangeKind;
  readonly payload: Record<string, unknown>;
  readonly baseVersion?: number;
  readonly idempotencyKey?: string;
}

export interface PreviewChangeDiffEntry {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly changeType: 'added' | 'removed' | 'modified';
}

export interface PreviewChangeResponse {
  readonly previewId: string;
  readonly entity: string;
  readonly entityId: string;
  readonly kind: ChangeKind;
  readonly baseVersion: number;
  readonly nextVersion: number;
  readonly diff: readonly PreviewChangeDiffEntry[];
  readonly warnings: readonly string[];
  readonly idempotentReplay: boolean;
}

export type EngineeringErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ENTITY_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export class EngineeringError extends Error {
  public readonly code: EngineeringErrorCode;
  public readonly details: Record<string, unknown>;

  public constructor(code: EngineeringErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'EngineeringError';
    this.code = code;
    this.details = details;
  }
}

export interface EntityRecord {
  readonly entity: string;
  readonly entityId: string;
  readonly version: number;
  readonly data: Record<string, unknown>;
}

export interface EntityRepo {
  find(entity: string, entityId: string): Promise<EntityRecord | null>;
}

export interface PreviewStore {
  findByIdempotencyKey(key: string): Promise<PreviewChangeResponse | null>;
  save(key: string, response: PreviewChangeResponse): Promise<void>;
}

export class InMemoryEntityRepo implements EntityRepo {
  private readonly records = new Map<string, EntityRecord>();

  public seed(record: EntityRecord): void {
    this.records.set(`${record.entity}:${record.entityId}`, record);
  }

  public async find(entity: string, entityId: string): Promise<EntityRecord | null> {
    return this.records.get(`${entity}:${entityId}`) ?? null;
  }
}

export class InMemoryPreviewStore implements PreviewStore {
  private readonly entries = new Map<string, PreviewChangeResponse>();

  public async findByIdempotencyKey(key: string): Promise<PreviewChangeResponse | null> {
    return this.entries.get(key) ?? null;
  }

  public async save(key: string, response: PreviewChangeResponse): Promise<void> {
    this.entries.set(key, response);
  }
}

const CHANGE_KINDS: readonly ChangeKind[] = ['create', 'update', 'delete'];
const MAX_ENTITY_LEN = 64;
const MAX_ID_LEN = 128;
const MAX_KEY_LEN = 200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new EngineeringError('INVALID_ARGUMENT', `${field} must be a non-empty string`, { field });
  }
  if (value.length > maxLen) {
    throw new EngineeringError('INVALID_ARGUMENT', `${field} exceeds max length ${maxLen}`, { field, maxLen });
  }
  return value;
}

function validateRequest(input: unknown): PreviewChangeRequest {
  if (!isPlainObject(input)) {
    throw new EngineeringError('INVALID_ARGUMENT', 'request body must be an object', {});
  }
  const entity = assertNonEmptyString(input['entity'], 'entity', MAX_ENTITY_LEN);
  const entityId = assertNonEmptyString(input['entityId'], 'entityId', MAX_ID_LEN);
  const kindRaw = input['kind'];
  if (typeof kindRaw !== 'string' || !CHANGE_KINDS.includes(kindRaw as ChangeKind)) {
    throw new EngineeringError('INVALID_ARGUMENT', 'kind must be one of create|update|delete', { field: 'kind' });
  }
  const kind = kindRaw as ChangeKind;
  const payload = input['payload'];
  if (!isPlainObject(payload)) {
    throw new EngineeringError('INVALID_ARGUMENT', 'payload must be a plain object', { field: 'payload' });
  }
  const baseVersionRaw = input['baseVersion'];
  let baseVersion: number | undefined;
  if (baseVersionRaw !== undefined) {
    if (typeof baseVersionRaw !== 'number' || !Number.isInteger(baseVersionRaw) || baseVersionRaw < 0) {
      throw new EngineeringError('INVALID_ARGUMENT', 'baseVersion must be a non-negative integer', { field: 'baseVersion' });
    }
    baseVersion = baseVersionRaw;
  }
  const keyRaw = input['idempotencyKey'];
  let idempotencyKey: string | undefined;
  if (keyRaw !== undefined) {
    idempotencyKey = assertNonEmptyString(keyRaw, 'idempotencyKey', MAX_KEY_LEN);
  }
  return { entity, entityId, kind, payload, baseVersion, idempotencyKey };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function computeDiff(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): PreviewChangeDiffEntry[] {
  const fields = new Set<string>([...Object.keys(before), ...Object.keys(after)]);
  const diff: PreviewChangeDiffEntry[] = [];
  for (const field of [...fields].sort()) {
    const hasBefore = Object.prototype.hasOwnProperty.call(before, field);
    const hasAfter = Object.prototype.hasOwnProperty.call(after, field);
    const beforeValue = before[field];
    const afterValue = after[field];
    if (!hasBefore && hasAfter) {
      diff.push({ field, before: null, after: afterValue, changeType: 'added' });
    } else if (hasBefore && !hasAfter) {
      diff.push({ field, before: beforeValue, after: null, changeType: 'removed' });
    } else if (stableStringify(beforeValue) !== stableStringify(afterValue)) {
      diff.push({ field, before: beforeValue, after: afterValue, changeType: 'modified' });
    }
  }
  return diff;
}

function buildPreviewId(req: PreviewChangeRequest, baseVersion: number): string {
  const hash = createHash('sha256')
    .update(`${req.entity}|${req.entityId}|${req.kind}|${baseVersion}|${stableStringify(req.payload)}`)
    .digest('hex')
    .slice(0, 24);
  return `pc_${hash}`;
}

export interface PreviewChangeDeps {
  readonly entityRepo: EntityRepo;
  readonly previewStore: PreviewStore;
}

export class PreviewChangeService {
  private readonly entityRepo: EntityRepo;
  private readonly previewStore: PreviewStore;

  public constructor(deps: PreviewChangeDeps) {
    this.entityRepo = deps.entityRepo;
    this.previewStore = deps.previewStore;
  }

  public async preview(rawInput: unknown): Promise<PreviewChangeResponse> {
    const req = validateRequest(rawInput);

    if (req.idempotencyKey !== undefined) {
      const existing = await this.previewStore.findByIdempotencyKey(req.idempotencyKey);
      if (existing !== null) {
        if (existing.entity !== req.entity || existing.entityId !== req.entityId || existing.kind !== req.kind) {
          throw new EngineeringError(
            'IDEMPOTENCY_CONFLICT',
            'idempotencyKey already used for a different change',
            { idempotencyKey: req.idempotencyKey },
          );
        }
        return { ...existing, idempotentReplay: true };
      }
    }

    const current = await this.entityRepo.find(req.entity, req.entityId);
    const warnings: string[] = [];
    let baseVersion: number;
    let beforeData: Record<string, unknown>;

    if (req.kind === 'create') {
      if (current !== null) {
        throw new EngineeringError('VERSION_CONFLICT', 'entity already exists for create preview', {
          entity: req.entity,
          entityId: req.entityId,
          currentVersion: current.version,
        });
      }
      baseVersion = 0;
      beforeData = {};
    } else {
      if (current === null) {
        throw new EngineeringError('ENTITY_NOT_FOUND', 'entity not found', {
          entity: req.entity,
          entityId: req.entityId,
        });
      }
      if (req.baseVersion !== undefined && req.baseVersion !== current.version) {
        throw new EngineeringError('VERSION_CONFLICT', 'baseVersion does not match current version', {
          expected: current.version,
          provided: req.baseVersion,
        });
      }
      baseVersion = current.version;
      beforeData = current.data;
    }

    let afterData: Record<string, unknown>;
    if (req.kind === 'delete') {
      afterData = {};
      if (Object.keys(req.payload).length > 0) {
        warnings.push('payload ignored for delete preview');
      }
    } else if (req.kind === 'create') {
      afterData = { ...req.payload };
    } else {
      afterData = { ...beforeData, ...req.payload };
    }

    const diff = computeDiff(beforeData, afterData);
    if (diff.length === 0) {
      warnings.push('no effective change detected');
    }

    const nextVersion = req.kind === 'delete' ? baseVersion + 1 : baseVersion + 1;
    const response: PreviewChangeResponse = {
      previewId: buildPreviewId(req, baseVersion),
      entity: req.entity,
      entityId: req.entityId,
      kind: req.kind,
      baseVersion,
      nextVersion,
      diff,
      warnings,
      idempotentReplay: false,
    };

    if (req.idempotencyKey !== undefined) {
      await this.previewStore.save(req.idempotencyKey, response);
    }
    return response;
  }
}

export interface HandlerResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export class PreviewChangeHandler {
  private readonly service: PreviewChangeService;

  public constructor(service: PreviewChangeService) {
    this.service = service;
  }

  public async handle(rawInput: unknown): Promise<HandlerResult> {
    try {
      const result = await this.service.preview(rawInput);
      return { status: 200, body: { ok: true, data: result } };
    } catch (error) {
      if (error instanceof EngineeringError) {
        const status = error.code === 'INVALID_ARGUMENT' ? 400 : error.code === 'ENTITY_NOT_FOUND' ? 404 : 409;
        return {
          status,
          body: { ok: false, error: { code: error.code, message: error.message, details: error.details } },
        };
      }
      const message = error instanceof Error ? error.message : 'unknown error';
      return { status: 500, body: { ok: false, error: { code: 'INTERNAL', message } } };
    }
  }
}

export function createPreviewChangeHandler(deps: PreviewChangeDeps): PreviewChangeHandler {
  return new PreviewChangeHandler(new PreviewChangeService(deps));
}
