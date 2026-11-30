import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedRevision: number;
  patch: {
    name?: string;
    meterCode?: string;
    ratedPowerKw?: number;
    enabled?: boolean;
  };
  operatorId: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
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

export interface EnergyMeterDraft {
  draftId: string;
  name: string;
  meterCode: string;
  ratedPowerKw: number;
  enabled: boolean;
  revision: number;
  updatedAt: string;
}

export interface DraftRepo {
  findById(draftId: string): Promise<EnergyMeterDraft | undefined>;
  save(draft: EnergyMeterDraft): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReviseDraftResponse | undefined>;
  save(key: string, response: ReviseDraftResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  idGenerator: () => string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): HandlerResult | ReviseDraftRequest {
  if (!isPlainObject(input)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const draftId = input['draftId'];
  const idempotencyKey = input['idempotencyKey'];
  const expectedRevision = input['expectedRevision'];
  const operatorId = input['operatorId'];
  const patch = input['patch'];

  if (!isNonEmptyString(draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!isFiniteNumber(expectedRevision) || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedRevision must be a non-negative integer' };
  }
  if (!isNonEmptyString(operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }

  const normalizedPatch: ReviseDraftRequest['patch'] = {};

  if (patch['name'] !== undefined) {
    if (!isNonEmptyString(patch['name'])) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.name must be a non-empty string' };
    }
    normalizedPatch.name = patch['name'];
  }
  if (patch['meterCode'] !== undefined) {
    if (!isNonEmptyString(patch['meterCode'])) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.meterCode must be a non-empty string' };
    }
    normalizedPatch.meterCode = patch['meterCode'];
  }
  if (patch['ratedPowerKw'] !== undefined) {
    if (!isFiniteNumber(patch['ratedPowerKw']) || patch['ratedPowerKw'] <= 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.ratedPowerKw must be a positive number' };
    }
    normalizedPatch.ratedPowerKw = patch['ratedPowerKw'];
  }
  if (patch['enabled'] !== undefined) {
    if (typeof patch['enabled'] !== 'boolean') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.enabled must be a boolean' };
    }
    normalizedPatch.enabled = patch['enabled'];
  }

  return {
    draftId,
    idempotencyKey,
    expectedRevision,
    patch: normalizedPatch,
    operatorId,
  };
}

function applyPatch(draft: EnergyMeterDraft, patch: ReviseDraftRequest['patch']): EnergyMeterDraft {
  return {
    draftId: draft.draftId,
    name: patch.name !== undefined ? patch.name : draft.name,
    meterCode: patch.meterCode !== undefined ? patch.meterCode : draft.meterCode,
    ratedPowerKw: patch.ratedPowerKw !== undefined ? patch.ratedPowerKw : draft.ratedPowerKw,
    enabled: patch.enabled !== undefined ? patch.enabled : draft.enabled,
    revision: draft.revision,
    updatedAt: draft.updatedAt,
  };
}

function isUnchanged(before: EnergyMeterDraft, after: EnergyMeterDraft): boolean {
  return (
    before.name === after.name &&
    before.meterCode === after.meterCode &&
    before.ratedPowerKw === after.ratedPowerKw &&
    before.enabled === after.enabled
  );
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  return async function reviseDraftHandler(input: unknown): Promise<HandlerResult> {
    const validated = validateRequest(input);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerError;
    }
    const req = validated as ReviseDraftRequest;

    try {
      const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(req.idempotencyKey);
      if (existingReceipt !== undefined) {
        return { ok: true, data: existingReceipt };
      }

      const draft = await deps.draftRepo.findById(req.draftId);
      if (draft === undefined) {
        return { ok: false, code: 'NOT_FOUND', message: `draft ${req.draftId} not found` };
      }

      if (draft.revision !== req.expectedRevision) {
        return {
          ok: false,
          code: 'REVISION_CONFLICT',
          message: `expected revision ${req.expectedRevision} but current is ${draft.revision}`,
        };
      }

      const patched = applyPatch(draft, req.patch);
      const unchanged = isUnchanged(draft, patched);
      const now = deps.clock.now();
      const updatedAt = now.toISOString();

      let savedDraft: EnergyMeterDraft;
      let resultKind: ResultKind;

      if (unchanged) {
        savedDraft = draft;
        resultKind = 'unchanged';
      } else {
        savedDraft = {
          ...patched,
          revision: draft.revision + 1,
          updatedAt,
        };
        await deps.draftRepo.save(savedDraft);
        resultKind = 'revised';
      }

      const response: ReviseDraftResponse = {
        receiptId: deps.idGenerator(),
        idempotencyKey: req.idempotencyKey,
        resultKind,
        draftId: savedDraft.draftId,
        revision: savedDraft.revision,
        updatedAt: savedDraft.updatedAt,
      };

      await deps.receiptRepo.save(req.idempotencyKey, response);
      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, code: 'INTERNAL_ERROR', message };
    }
  };
}

export function createInMemoryDeps(seed: EnergyMeterDraft[] = []): HandlerDeps {
  const drafts = new Map<string, EnergyMeterDraft>();
  for (const draft of seed) {
    drafts.set(draft.draftId, { ...draft });
  }
  const receipts = new Map<string, ReviseDraftResponse>();

  const draftRepo: DraftRepo = {
    async findById(draftId: string): Promise<EnergyMeterDraft | undefined> {
      const found = drafts.get(draftId);
      return found === undefined ? undefined : { ...found };
    },
    async save(draft: EnergyMeterDraft): Promise<void> {
      drafts.set(draft.draftId, { ...draft });
    },
  };

  const receiptRepo: ReceiptRepo = {
    async findByIdempotencyKey(key: string): Promise<ReviseDraftResponse | undefined> {
      const found = receipts.get(key);
      return found === undefined ? undefined : { ...found };
    },
    async save(key: string, response: ReviseDraftResponse): Promise<void> {
      receipts.set(key, { ...response });
    },
  };

  const clock: Clock = {
    now(): Date {
      return new Date();
    },
  };

  const idGenerator = (): string => randomUUID();

  return { draftRepo, receiptRepo, clock, idGenerator };
}

export const handler = createReviseDraftHandler(createInMemoryDeps());
