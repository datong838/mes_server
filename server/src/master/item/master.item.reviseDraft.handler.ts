import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  itemId: string;
  draftVersion: number;
  patch: Record<string, unknown>;
  idempotencyKey?: string;
  operatorId?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  itemId: string;
  draftVersion: number;
  revisedFields: string[];
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ITEM_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export type HandlerResult = { ok: true; data: ReviseDraftResponse } | HandlerError;

export interface ItemDraftRecord {
  itemId: string;
  draftVersion: number;
  fields: Record<string, unknown>;
}

export interface ReviseDraftRepo {
  findDraft(itemId: string): Promise<ItemDraftRecord | null>;
  saveDraft(record: ItemDraftRecord): Promise<void>;
  findReceipt(idempotencyKey: string): Promise<ReviseDraftResponse | null>;
  saveReceipt(idempotencyKey: string, response: ReviseDraftResponse): Promise<void>;
}

export interface HandlerDeps {
  repo: ReviseDraftRepo;
  newId?: () => string;
  now?: () => number;
}

const MAX_PATCH_KEYS = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function validateRequest(req: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (!isPlainObject(req)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const itemId = req['itemId'];
  if (typeof itemId !== 'string' || itemId.trim().length === 0) {
    return fail('INVALID_ARGUMENT', 'itemId is required and must be a non-empty string');
  }
  const draftVersion = req['draftVersion'];
  if (typeof draftVersion !== 'number' || !Number.isInteger(draftVersion) || draftVersion < 1) {
    return fail('INVALID_ARGUMENT', 'draftVersion must be a positive integer');
  }
  const patch = req['patch'];
  if (!isPlainObject(patch)) {
    return fail('INVALID_ARGUMENT', 'patch must be a plain object');
  }
  const patchKeys = Object.keys(patch);
  if (patchKeys.length === 0) {
    return fail('INVALID_ARGUMENT', 'patch must contain at least one field');
  }
  if (patchKeys.length > MAX_PATCH_KEYS) {
    return fail('INVALID_ARGUMENT', `patch must not exceed ${MAX_PATCH_KEYS} fields`);
  }
  const rawKey = req['idempotencyKey'];
  if (rawKey !== undefined && (typeof rawKey !== 'string' || rawKey.trim().length === 0)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string when provided');
  }
  const rawOperator = req['operatorId'];
  if (rawOperator !== undefined && (typeof rawOperator !== 'string' || rawOperator.trim().length === 0)) {
    return fail('INVALID_ARGUMENT', 'operatorId must be a non-empty string when provided');
  }
  const value: ReviseDraftRequest = {
    itemId: itemId.trim(),
    draftVersion,
    patch,
  };
  if (typeof rawKey === 'string') {
    value.idempotencyKey = rawKey.trim();
  }
  if (typeof rawOperator === 'string') {
    value.operatorId = rawOperator.trim();
  }
  return { ok: true, value };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;

  return async function handler(req: unknown): Promise<HandlerResult> {
    const parsed = validateRequest(req);
    if (!('ok' in parsed) || parsed.ok !== true) {
      return parsed as HandlerError;
    }
    const input = parsed.value;
    const idempotencyKey = input.idempotencyKey ?? newId();

    const existingReceipt = await deps.repo.findReceipt(idempotencyKey);
    if (existingReceipt !== null) {
      if (existingReceipt.itemId !== input.itemId) {
        return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey already used for another item');
      }
      return { ok: true, data: existingReceipt };
    }

    const draft = await deps.repo.findDraft(input.itemId);
    if (draft === null) {
      return fail('ITEM_NOT_FOUND', `item ${input.itemId} not found`);
    }
    if (draft.draftVersion !== input.draftVersion) {
      return fail(
        'VERSION_CONFLICT',
        `draftVersion mismatch: expected ${draft.draftVersion}, got ${input.draftVersion}`,
      );
    }

    const revisedFields: string[] = [];
    const nextFields: Record<string, unknown> = { ...draft.fields };
    for (const key of Object.keys(input.patch)) {
      const nextValue = input.patch[key];
      if (!sameValue(nextFields[key], nextValue)) {
        nextFields[key] = nextValue;
        revisedFields.push(key);
      }
    }

    const resultKind: ResultKind = revisedFields.length > 0 ? 'revised' : 'unchanged';
    const nextVersion = resultKind === 'revised' ? draft.draftVersion + 1 : draft.draftVersion;

    if (resultKind === 'revised') {
      await deps.repo.saveDraft({
        itemId: draft.itemId,
        draftVersion: nextVersion,
        fields: nextFields,
      });
    }

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey,
      resultKind,
      itemId: draft.itemId,
      draftVersion: nextVersion,
      revisedFields,
    };
    await deps.repo.saveReceipt(idempotencyKey, response);
    return { ok: true, data: response };
  };
}

export function createInMemoryReviseDraftRepo(seed: ItemDraftRecord[] = []): ReviseDraftRepo {
  const drafts = new Map<string, ItemDraftRecord>();
  for (const record of seed) {
    drafts.set(record.itemId, { ...record, fields: { ...record.fields } });
  }
  const receipts = new Map<string, ReviseDraftResponse>();
  return {
    async findDraft(itemId: string): Promise<ItemDraftRecord | null> {
      const found = drafts.get(itemId);
      if (found === undefined) {
        return null;
      }
      return { ...found, fields: { ...found.fields } };
    },
    async saveDraft(record: ItemDraftRecord): Promise<void> {
      drafts.set(record.itemId, { ...record, fields: { ...record.fields } });
    },
    async findReceipt(idempotencyKey: string): Promise<ReviseDraftResponse | null> {
      const found = receipts.get(idempotencyKey);
      return found === undefined ? null : { ...found, revisedFields: [...found.revisedFields] };
    },
    async saveReceipt(idempotencyKey: string, response: ReviseDraftResponse): Promise<void> {
      receipts.set(idempotencyKey, { ...response, revisedFields: [...response.revisedFields] });
    },
  };
}
