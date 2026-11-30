import { randomUUID } from 'node:crypto';

export type ResultKind = 'applied' | 'rejected';

export interface ReviseDraftRequest {
  draftId: string;
  expectedVersion: number;
  idempotencyKey: string;
  patch: ShipmentPolicyPatch;
  operatorId: string;
}

export interface ShipmentPolicyPatch {
  name?: string;
  carrierCode?: string;
  serviceLevel?: string;
  maxWeightKg?: number;
  cutoffHour?: number;
  enabled?: boolean;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface ShipmentPolicyDraftRecord {
  draftId: string;
  version: number;
  name: string;
  carrierCode: string;
  serviceLevel: string;
  maxWeightKg: number;
  cutoffHour: number;
  enabled: boolean;
  updatedAt: string;
}

export interface ReviseDraftRepo {
  findDraft(draftId: string): Promise<ShipmentPolicyDraftRecord | null>;
  saveDraft(record: ShipmentPolicyDraftRecord): Promise<void>;
  findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<ReviseDraftResponse | null>;
  saveReceipt(receipt: ReviseDraftResponse): Promise<void>;
}

export interface ReviseDraftDeps {
  repo: ReviseDraftRepo;
  newId?: () => string;
  now?: () => Date;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  if (v == null || typeof v !== 'object') return false;
  const candidate = v as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

const PATCH_KEYS: ReadonlyArray<keyof ShipmentPolicyPatch> = [
  'name',
  'carrierCode',
  'serviceLevel',
  'maxWeightKg',
  'cutoffHour',
  'enabled',
];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validatePatch(patch: unknown): ShipmentPolicyPatch | HandlerError {
  if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) {
    return { code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }
  const raw = patch as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (keys.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'patch must not be empty' };
  }
  for (const key of keys) {
    if (!(PATCH_KEYS as ReadonlyArray<string>).includes(key)) {
      return { code: 'INVALID_ARGUMENT', message: `unknown patch field: ${key}` };
    }
  }
  const out: ShipmentPolicyPatch = {};
  if ('name' in raw) {
    if (!isNonEmptyString(raw.name)) {
      return { code: 'INVALID_ARGUMENT', message: 'patch.name must be a non-empty string' };
    }
    out.name = raw.name;
  }
  if ('carrierCode' in raw) {
    if (!isNonEmptyString(raw.carrierCode)) {
      return { code: 'INVALID_ARGUMENT', message: 'patch.carrierCode must be a non-empty string' };
    }
    out.carrierCode = raw.carrierCode;
  }
  if ('serviceLevel' in raw) {
    if (!isNonEmptyString(raw.serviceLevel)) {
      return { code: 'INVALID_ARGUMENT', message: 'patch.serviceLevel must be a non-empty string' };
    }
    out.serviceLevel = raw.serviceLevel;
  }
  if ('maxWeightKg' in raw) {
    if (!isFiniteNumber(raw.maxWeightKg) || raw.maxWeightKg <= 0) {
      return { code: 'INVALID_ARGUMENT', message: 'patch.maxWeightKg must be a positive number' };
    }
    out.maxWeightKg = raw.maxWeightKg;
  }
  if ('cutoffHour' in raw) {
    if (!isFiniteNumber(raw.cutoffHour) || !Number.isInteger(raw.cutoffHour) || raw.cutoffHour < 0 || raw.cutoffHour > 23) {
      return { code: 'INVALID_ARGUMENT', message: 'patch.cutoffHour must be an integer in [0,23]' };
    }
    out.cutoffHour = raw.cutoffHour;
  }
  if ('enabled' in raw) {
    if (typeof raw.enabled !== 'boolean') {
      return { code: 'INVALID_ARGUMENT', message: 'patch.enabled must be a boolean' };
    }
    out.enabled = raw.enabled;
  }
  return out;
}

function validateRequest(req: unknown): ReviseDraftRequest | HandlerError {
  if (req == null || typeof req !== 'object' || Array.isArray(req)) {
    return { code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const raw = req as Record<string, unknown>;
  if (!isNonEmptyString(raw.draftId)) {
    return { code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isFiniteNumber(raw.expectedVersion) || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 1) {
    return { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  const patch = validatePatch(raw.patch);
  if (isHandlerError(patch)) {
    return patch;
  }
  return {
    draftId: raw.draftId,
    expectedVersion: raw.expectedVersion,
    idempotencyKey: raw.idempotencyKey,
    operatorId: raw.operatorId,
    patch,
  };
}

function applyPatch(
  base: ShipmentPolicyDraftRecord,
  patch: ShipmentPolicyPatch,
): ShipmentPolicyDraftRecord {
  return {
    draftId: base.draftId,
    version: base.version + 1,
    name: patch.name ?? base.name,
    carrierCode: patch.carrierCode ?? base.carrierCode,
    serviceLevel: patch.serviceLevel ?? base.serviceLevel,
    maxWeightKg: patch.maxWeightKg ?? base.maxWeightKg,
    cutoffHour: patch.cutoffHour ?? base.cutoffHour,
    enabled: patch.enabled ?? base.enabled,
    updatedAt: base.updatedAt,
  };
}

export function createReviseDraftHandler(deps: ReviseDraftDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function handler(req: unknown): Promise<ReviseDraftResponse> {
    const parsed = validateRequest(req);
    if (isHandlerError(parsed)) {
      return {
        receiptId: newId(),
        idempotencyKey: '',
        resultKind: 'rejected',
        draftId: '',
        version: 0,
        errorCode: parsed.code,
        errorMessage: parsed.message,
      };
    }

    const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(parsed.idempotencyKey);
    if (existingReceipt != null) {
      return existingReceipt;
    }

    const draft = await deps.repo.findDraft(parsed.draftId);
    if (draft == null) {
      const rejected: ReviseDraftResponse = {
        receiptId: newId(),
        idempotencyKey: parsed.idempotencyKey,
        resultKind: 'rejected',
        draftId: parsed.draftId,
        version: 0,
        errorCode: 'DRAFT_NOT_FOUND',
        errorMessage: `draft not found: ${parsed.draftId}`,
      };
      await deps.repo.saveReceipt(rejected);
      return rejected;
    }

    if (draft.version !== parsed.expectedVersion) {
      const rejected: ReviseDraftResponse = {
        receiptId: newId(),
        idempotencyKey: parsed.idempotencyKey,
        resultKind: 'rejected',
        draftId: parsed.draftId,
        version: draft.version,
        errorCode: 'VERSION_CONFLICT',
        errorMessage: `expected version ${parsed.expectedVersion} but current is ${draft.version}`,
      };
      await deps.repo.saveReceipt(rejected);
      return rejected;
    }

    const updated = applyPatch(draft, parsed.patch);
    updated.updatedAt = now().toISOString();
    await deps.repo.saveDraft(updated);

    const receipt: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: parsed.idempotencyKey,
      resultKind: 'applied',
      draftId: updated.draftId,
      version: updated.version,
    };
    await deps.repo.saveReceipt(receipt);
    return receipt;
  };
}

export function createInMemoryReviseDraftRepo(
  seed: ReadonlyArray<ShipmentPolicyDraftRecord> = [],
): ReviseDraftRepo {
  const drafts = new Map<string, ShipmentPolicyDraftRecord>();
  for (const item of seed) {
    drafts.set(item.draftId, { ...item });
  }
  const receipts = new Map<string, ReviseDraftResponse>();
  return {
    async findDraft(draftId: string): Promise<ShipmentPolicyDraftRecord | null> {
      const found = drafts.get(draftId);
      return found == null ? null : { ...found };
    },
    async saveDraft(record: ShipmentPolicyDraftRecord): Promise<void> {
      drafts.set(record.draftId, { ...record });
    },
    async findReceiptByIdempotencyKey(
      idempotencyKey: string,
    ): Promise<ReviseDraftResponse | null> {
      const found = receipts.get(idempotencyKey);
      return found == null ? null : { ...found };
    },
    async saveReceipt(receipt: ReviseDraftResponse): Promise<void> {
      receipts.set(receipt.idempotencyKey, { ...receipt });
    },
  };
}
