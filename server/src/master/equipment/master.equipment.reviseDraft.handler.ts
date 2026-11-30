import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'noop';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    name?: string;
    code?: string;
    category?: string;
    location?: string;
    attributes?: Record<string, string | number | boolean>;
  };
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface EquipmentDraftRecord {
  draftId: string;
  version: number;
  name: string;
  code: string;
  category: string;
  location: string;
  attributes: Record<string, string | number | boolean>;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  draftId: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface EquipmentDraftRepo {
  findDraft(draftId: string): EquipmentDraftRecord | undefined;
  saveDraft(record: EquipmentDraftRecord): void;
  findIdempotency(key: string): IdempotencyRecord | undefined;
  saveIdempotency(record: IdempotencyRecord): void;
}

export class InMemoryEquipmentDraftRepo implements EquipmentDraftRepo {
  private readonly drafts = new Map<string, EquipmentDraftRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  findDraft(draftId: string): EquipmentDraftRecord | undefined {
    const found = this.drafts.get(draftId);
    return found === undefined ? undefined : { ...found, attributes: { ...found.attributes } };
  }

  saveDraft(record: EquipmentDraftRecord): void {
    this.drafts.set(record.draftId, { ...record, attributes: { ...record.attributes } });
  }

  findIdempotency(key: string): IdempotencyRecord | undefined {
    const found = this.idempotency.get(key);
    return found === undefined ? undefined : { ...found, response: { ...found.response } };
  }

  saveIdempotency(record: IdempotencyRecord): void {
    this.idempotency.set(record.idempotencyKey, { ...record, response: { ...record.response } });
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAttributeValue(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fingerprintRequest(req: ReviseDraftRequest): string {
  const patch = req.patch;
  const attributes = patch.attributes;
  const normalizedAttributes: Record<string, string | number | boolean> = {};
  if (attributes !== undefined) {
    for (const key of Object.keys(attributes).sort()) {
      const v = attributes[key];
      if (v !== undefined) {
        normalizedAttributes[key] = v;
      }
    }
  }
  const normalized = {
    draftId: req.draftId,
    expectedVersion: req.expectedVersion,
    patch: {
      name: patch.name ?? null,
      code: patch.code ?? null,
      category: patch.category ?? null,
      location: patch.location ?? null,
      attributes: normalizedAttributes,
    },
  };
  return JSON.stringify(normalized);
}

function validateRequest(input: unknown): HandlerResult | ReviseDraftRequest {
  if (!isPlainObject(input)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const draftId = input['draftId'];
  if (!isNonEmptyString(draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  const idempotencyKey = input['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  const expectedVersion = input['expectedVersion'];
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a non-negative integer' };
  }
  const rawPatch = input['patch'];
  if (!isPlainObject(rawPatch)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }

  const patch: ReviseDraftRequest['patch'] = {};
  const stringFields: Array<'name' | 'code' | 'category' | 'location'> = ['name', 'code', 'category', 'location'];
  for (const field of stringFields) {
    const value = rawPatch[field];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== 'string') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `patch.${field} must be a string` };
    }
    patch[field] = value;
  }

  const rawAttributes = rawPatch['attributes'];
  if (rawAttributes !== undefined) {
    if (!isPlainObject(rawAttributes)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.attributes must be an object' };
    }
    const attributes: Record<string, string | number | boolean> = {};
    for (const key of Object.keys(rawAttributes)) {
      const value = rawAttributes[key];
      if (!isAttributeValue(value)) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENT',
          message: `patch.attributes.${key} must be string, number or boolean`,
        };
      }
      attributes[key] = value;
    }
    patch.attributes = attributes;
  }

  return {
    draftId,
    idempotencyKey,
    expectedVersion,
    patch,
  };
}

function hasPatchContent(patch: ReviseDraftRequest['patch']): boolean {
  if (patch.name !== undefined) return true;
  if (patch.code !== undefined) return true;
  if (patch.category !== undefined) return true;
  if (patch.location !== undefined) return true;
  if (patch.attributes !== undefined && Object.keys(patch.attributes).length > 0) return true;
  return false;
}

export class ReviseDraftService {
  constructor(
    private readonly repo: EquipmentDraftRepo,
    private readonly now: () => Date,
    private readonly newId: () => string,
  ) {}

  revise(req: ReviseDraftRequest): HandlerResult {
    const fingerprint = fingerprintRequest(req);

    const existingIdem = this.repo.findIdempotency(req.idempotencyKey);
    if (existingIdem !== undefined) {
      if (existingIdem.requestFingerprint !== fingerprint) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey reused with a different request payload',
        };
      }
      return { ok: true, data: { ...existingIdem.response } };
    }

    const draft = this.repo.findDraft(req.draftId);
    if (draft === undefined) {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: `draft ${req.draftId} not found` };
    }

    if (draft.version !== req.expectedVersion) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: `expected version ${req.expectedVersion} but current version is ${draft.version}`,
      };
    }

    const nowIso = this.now().toISOString();

    if (!hasPatchContent(req.patch)) {
      const noopResponse: ReviseDraftResponse = {
        receiptId: this.newId(),
        idempotencyKey: req.idempotencyKey,
        resultKind: 'noop',
        draftId: draft.draftId,
        version: draft.version,
        revisedAt: nowIso,
      };
      this.repo.saveIdempotency({
        idempotencyKey: req.idempotencyKey,
        draftId: draft.draftId,
        requestFingerprint: fingerprint,
        response: noopResponse,
      });
      return { ok: true, data: noopResponse };
    }

    const nextAttributes: Record<string, string | number | boolean> = { ...draft.attributes };
    if (req.patch.attributes !== undefined) {
      for (const key of Object.keys(req.patch.attributes)) {
        const value = req.patch.attributes[key];
        if (value !== undefined) {
          nextAttributes[key] = value;
        }
      }
    }

    const updated: EquipmentDraftRecord = {
      draftId: draft.draftId,
      version: draft.version + 1,
      name: req.patch.name ?? draft.name,
      code: req.patch.code ?? draft.code,
      category: req.patch.category ?? draft.category,
      location: req.patch.location ?? draft.location,
      attributes: nextAttributes,
      updatedAt: nowIso,
    };
    this.repo.saveDraft(updated);

    const response: ReviseDraftResponse = {
      receiptId: this.newId(),
      idempotencyKey: req.idempotencyKey,
      resultKind: 'revised',
      draftId: updated.draftId,
      version: updated.version,
      revisedAt: nowIso,
    };

    this.repo.saveIdempotency({
      idempotencyKey: req.idempotencyKey,
      draftId: updated.draftId,
      requestFingerprint: fingerprint,
      response,
    });

    return { ok: true, data: response };
  }
}

export interface HandlerDeps {
  repo?: EquipmentDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

export function createReviseDraftHandler(deps: HandlerDeps = {}) {
  const repo: EquipmentDraftRepo = deps.repo ?? new InMemoryEquipmentDraftRepo();
  const now: () => Date = deps.now ?? (() => new Date());
  const newId: () => string = deps.newId ?? randomUUID;
  const service = new ReviseDraftService(repo, now, newId);

  return function reviseDraftHandler(input: unknown): HandlerResult {
    const validated = validateRequest(input);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerError;
    }
    try {
      return service.revise(validated as ReviseDraftRequest);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, code: 'INTERNAL_ERROR', message };
    }
  };
}

export const handler = createReviseDraftHandler();
export default handler;
