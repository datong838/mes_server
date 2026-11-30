import { randomUUID } from 'node:crypto';

export type ResultKind = 'draft' | 'revised';

export interface ReviseDraftRequest {
  inspectionId: string;
  draftId: string;
  idempotencyKey: string;
  revision: number;
  patch: {
    items?: Array<{ itemId: string; value: number; remark?: string }>;
    remark?: string;
  };
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  inspectionId: string;
  draftId: string;
  revision: number;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
}

export type HandlerResult =
  | { ok: true; value: ReviseDraftResponse }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  inspectionId: string;
  draftId: string;
  revision: number;
  items: Array<{ itemId: string; value: number; remark?: string }>;
  remark?: string;
}

export interface ReviseDraftDeps {
  loadDraft: (inspectionId: string, draftId: string) => Promise<DraftRecord | null>;
  saveDraft: (record: DraftRecord) => Promise<void>;
  findReceipt: (idempotencyKey: string) => Promise<ReviseDraftResponse | null>;
  saveReceipt: (response: ReviseDraftResponse) => Promise<void>;
  newId?: () => string;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function fail(code: HandlerErrorCode, message: string): HandlerResult {
  return { ok: false, error: { code, message } };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(req: unknown): ReviseDraftRequest | HandlerError {
  if (req == null || typeof req !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const r = req as Record<string, unknown>;
  if (!isNonEmptyString(r.inspectionId)) {
    return { code: 'INVALID_ARGUMENT', message: 'inspectionId is required' };
  }
  if (!isNonEmptyString(r.draftId)) {
    return { code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(r.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (typeof r.revision !== 'number' || !Number.isInteger(r.revision) || r.revision < 1) {
    return { code: 'INVALID_ARGUMENT', message: 'revision must be a positive integer' };
  }
  if (r.patch == null || typeof r.patch !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'patch is required' };
  }
  const patch = r.patch as Record<string, unknown>;
  const items: Array<{ itemId: string; value: number; remark?: string }> = [];
  if (patch.items !== undefined) {
    if (!Array.isArray(patch.items)) {
      return { code: 'INVALID_ARGUMENT', message: 'patch.items must be an array' };
    }
    for (const raw of patch.items) {
      if (raw == null || typeof raw !== 'object') {
        return { code: 'INVALID_ARGUMENT', message: 'patch.items entries must be objects' };
      }
      const item = raw as Record<string, unknown>;
      if (!isNonEmptyString(item.itemId)) {
        return { code: 'INVALID_ARGUMENT', message: 'patch.items[].itemId is required' };
      }
      if (typeof item.value !== 'number' || !Number.isFinite(item.value)) {
        return { code: 'INVALID_ARGUMENT', message: 'patch.items[].value must be a finite number' };
      }
      if (item.remark !== undefined && typeof item.remark !== 'string') {
        return { code: 'INVALID_ARGUMENT', message: 'patch.items[].remark must be a string' };
      }
      const entry: { itemId: string; value: number; remark?: string } = {
        itemId: item.itemId,
        value: item.value,
      };
      if (typeof item.remark === 'string') {
        entry.remark = item.remark;
      }
      items.push(entry);
    }
  }
  if (patch.remark !== undefined && typeof patch.remark !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'patch.remark must be a string' };
  }
  const patchOut: ReviseDraftRequest['patch'] = {};
  if (patch.items !== undefined) {
    patchOut.items = items;
  }
  if (typeof patch.remark === 'string') {
    patchOut.remark = patch.remark;
  }
  return {
    inspectionId: r.inspectionId,
    draftId: r.draftId,
    idempotencyKey: r.idempotencyKey,
    revision: r.revision,
    patch: patchOut,
  };
}

export async function reviseDraft(
  req: unknown,
  deps: ReviseDraftDeps,
): Promise<HandlerResult> {
  const parsed = validateRequest(req);
  if (isHandlerError(parsed)) {
    return fail(parsed.code, parsed.message);
  }
  const input = parsed;

  const existing = await deps.findReceipt(input.idempotencyKey);
  if (existing !== null) {
    if (
      existing.inspectionId !== input.inspectionId ||
      existing.draftId !== input.draftId
    ) {
      return fail(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey already used for a different draft',
      );
    }
    return { ok: true, value: existing };
  }

  const draft = await deps.loadDraft(input.inspectionId, input.draftId);
  if (draft === null) {
    return fail('NOT_FOUND', 'draft not found');
  }
  if (draft.revision !== input.revision) {
    return fail(
      'REVISION_CONFLICT',
      `expected revision ${draft.revision}, got ${input.revision}`,
    );
  }

  const mergedItems = draft.items.map((it) => ({ ...it }));
  if (input.patch.items !== undefined) {
    for (const patchItem of input.patch.items) {
      const idx = mergedItems.findIndex((it) => it.itemId === patchItem.itemId);
      if (idx >= 0) {
        const current = mergedItems[idx];
        const next: { itemId: string; value: number; remark?: string } = {
          itemId: current.itemId,
          value: patchItem.value,
        };
        const remark = patchItem.remark !== undefined ? patchItem.remark : current.remark;
        if (remark !== undefined) {
          next.remark = remark;
        }
        mergedItems[idx] = next;
      } else {
        const next: { itemId: string; value: number; remark?: string } = {
          itemId: patchItem.itemId,
          value: patchItem.value,
        };
        if (patchItem.remark !== undefined) {
          next.remark = patchItem.remark;
        }
        mergedItems.push(next);
      }
    }
  }

  const nextRevision = draft.revision + 1;
  const nextDraft: DraftRecord = {
    inspectionId: draft.inspectionId,
    draftId: draft.draftId,
    revision: nextRevision,
    items: mergedItems,
  };
  const remark = input.patch.remark !== undefined ? input.patch.remark : draft.remark;
  if (remark !== undefined) {
    nextDraft.remark = remark;
  }

  await deps.saveDraft(nextDraft);

  const newId = deps.newId ?? randomUUID;
  const response: ReviseDraftResponse = {
    receiptId: newId(),
    idempotencyKey: input.idempotencyKey,
    resultKind: 'revised',
    inspectionId: nextDraft.inspectionId,
    draftId: nextDraft.draftId,
    revision: nextDraft.revision,
  };
  await deps.saveReceipt(response);
  return { ok: true, value: response };
}

export interface HandlerRequest {
  body: unknown;
}

export async function handler(
  req: HandlerRequest,
  deps: ReviseDraftDeps,
): Promise<HandlerResult> {
  return reviseDraft(req.body, deps);
}

export default handler;
