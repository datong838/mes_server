import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  productSpecId: string;
  draftId: string;
  expectedVersion: number;
  patch: {
    title?: string;
    description?: string;
    attributes?: Record<string, string | number | boolean>;
  };
  idempotencyKey?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  productSpecId: string;
  draftId: string;
  version: number;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: HandlerErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface DraftRecord {
  productSpecId: string;
  draftId: string;
  version: number;
  title: string;
  description: string;
  attributes: Record<string, string | number | boolean>;
}

export interface DraftRepo {
  findDraft(productSpecId: string, draftId: string): Promise<DraftRecord | null>;
  saveDraft(record: DraftRecord): Promise<void>;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  productSpecId: string;
  draftId: string;
  version: number;
}

export interface ReceiptRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | null>;
  saveReceipt(record: ReceiptRecord): Promise<void>;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  newId?: () => string;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isAttributeValue(v: unknown): v is string | number | boolean {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function validateRequest(req: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (!isPlainObject(req)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const productSpecId = req['productSpecId'];
  const draftId = req['draftId'];
  const expectedVersion = req['expectedVersion'];
  const patch = req['patch'];
  const idempotencyKey = req['idempotencyKey'];

  if (!isNonEmptyString(productSpecId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'productSpecId is required' };
  }
  if (!isNonEmptyString(draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' };
  }
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }
  if (idempotencyKey !== undefined && !isNonEmptyString(idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string' };
  }

  const title = patch['title'];
  const description = patch['description'];
  const attributes = patch['attributes'];

  if (title !== undefined && !isNonEmptyString(title)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.title must be a non-empty string' };
  }
  if (description !== undefined && typeof description !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.description must be a string' };
  }
  if (attributes !== undefined) {
    if (!isPlainObject(attributes)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.attributes must be an object' };
    }
    for (const key of Object.keys(attributes)) {
      if (!isAttributeValue(attributes[key])) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENT',
          message: `patch.attributes.${key} must be string | number | boolean`,
        };
      }
    }
  }

  const value: ReviseDraftRequest = {
    productSpecId,
    draftId,
    expectedVersion,
    patch: {},
  };
  if (title !== undefined) {
    value.patch.title = title;
  }
  if (description !== undefined) {
    value.patch.description = description;
  }
  if (attributes !== undefined) {
    const attrs: Record<string, string | number | boolean> = {};
    for (const key of Object.keys(attributes)) {
      const raw = attributes[key];
      if (isAttributeValue(raw)) {
        attrs[key] = raw;
      }
    }
    value.patch.attributes = attrs;
  }
  if (idempotencyKey !== undefined) {
    value.idempotencyKey = idempotencyKey;
  }
  return { ok: true, value };
}

function patchIsEmpty(patch: ReviseDraftRequest['patch']): boolean {
  return (
    patch.title === undefined &&
    patch.description === undefined &&
    (patch.attributes === undefined || Object.keys(patch.attributes).length === 0)
  );
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;

  return async function handler(req: unknown): Promise<HandlerResult> {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return validated;
    }
    const input = validated.value;
    const idempotencyKey = input.idempotencyKey ?? `revise:${input.productSpecId}:${input.draftId}:${input.expectedVersion}`;

    const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(idempotencyKey);
    if (existingReceipt) {
      if (
        existingReceipt.productSpecId !== input.productSpecId ||
        existingReceipt.draftId !== input.draftId
      ) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different draft',
        };
      }
      return {
        ok: true,
        data: {
          receiptId: existingReceipt.receiptId,
          idempotencyKey: existingReceipt.idempotencyKey,
          resultKind: existingReceipt.resultKind,
          productSpecId: existingReceipt.productSpecId,
          draftId: existingReceipt.draftId,
          version: existingReceipt.version,
        },
      };
    }

    const draft = await deps.draftRepo.findDraft(input.productSpecId, input.draftId);
    if (!draft) {
      return { ok: false, code: 'NOT_FOUND', message: 'draft not found' };
    }
    if (draft.version !== input.expectedVersion) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: `expected version ${input.expectedVersion} but current is ${draft.version}`,
      };
    }

    const unchanged = patchIsEmpty(input.patch);
    const nextVersion = unchanged ? draft.version : draft.version + 1;
    const nextDraft: DraftRecord = {
      productSpecId: draft.productSpecId,
      draftId: draft.draftId,
      version: nextVersion,
      title: input.patch.title ?? draft.title,
      description: input.patch.description ?? draft.description,
      attributes: input.patch.attributes
        ? { ...draft.attributes, ...input.patch.attributes }
        : { ...draft.attributes },
    };

    if (!unchanged) {
      await deps.draftRepo.saveDraft(nextDraft);
    }

    const receipt: ReceiptRecord = {
      receiptId: newId(),
      idempotencyKey,
      resultKind: unchanged ? 'unchanged' : 'revised',
      productSpecId: nextDraft.productSpecId,
      draftId: nextDraft.draftId,
      version: nextDraft.version,
    };
    await deps.receiptRepo.saveReceipt(receipt);

    return {
      ok: true,
      data: {
        receiptId: receipt.receiptId,
        idempotencyKey: receipt.idempotencyKey,
        resultKind: receipt.resultKind,
        productSpecId: receipt.productSpecId,
        draftId: receipt.draftId,
        version: receipt.version,
      },
    };
  };
}

export interface InMemoryStore {
  drafts: Map<string, DraftRecord>;
  receipts: Map<string, ReceiptRecord>;
}

export function createInMemoryDeps(store?: InMemoryStore): HandlerDeps & { store: InMemoryStore } {
  const state: InMemoryStore = store ?? { drafts: new Map(), receipts: new Map() };
  const draftKey = (productSpecId: string, draftId: string): string => `${productSpecId}::${draftId}`;
  return {
    store: state,
    draftRepo: {
      async findDraft(productSpecId: string, draftId: string): Promise<DraftRecord | null> {
        const found = state.drafts.get(draftKey(productSpecId, draftId));
        return found ? { ...found, attributes: { ...found.attributes } } : null;
      },
      async saveDraft(record: DraftRecord): Promise<void> {
        state.drafts.set(draftKey(record.productSpecId, record.draftId), {
          ...record,
          attributes: { ...record.attributes },
        });
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | null> {
        const found = state.receipts.get(idempotencyKey);
        return found ? { ...found } : null;
      },
      async saveReceipt(record: ReceiptRecord): Promise<void> {
        state.receipts.set(record.idempotencyKey, { ...record });
      },
    },
  };
}
