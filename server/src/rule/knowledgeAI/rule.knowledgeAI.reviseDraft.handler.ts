import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'replayed';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  instruction: string;
  baseRevision?: number;
  actor?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
  content: string;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'REVISION_CONFLICT';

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

export interface DraftRecord {
  draftId: string;
  revision: number;
  content: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface DraftRepo {
  get(draftId: string): DraftRecord | undefined;
  save(record: DraftRecord): void;
}

export interface IdempotencyRepo {
  get(key: string): IdempotencyRecord | undefined;
  save(record: IdempotencyRecord): void;
}

export interface ReviseDraftDeps {
  draftRepo: DraftRepo;
  idempotencyRepo: IdempotencyRepo;
  now?: () => Date;
  newId?: () => string;
}

const MAX_INSTRUCTION_LENGTH = 4000;
const MAX_KEY_LENGTH = 200;

export function createInMemoryDraftRepo(seed: DraftRecord[] = []): DraftRepo {
  const store = new Map<string, DraftRecord>();
  for (const record of seed) {
    store.set(record.draftId, { ...record });
  }
  return {
    get(draftId: string): DraftRecord | undefined {
      const found = store.get(draftId);
      return found ? { ...found } : undefined;
    },
    save(record: DraftRecord): void {
      store.set(record.draftId, { ...record });
    },
  };
}

export function createInMemoryIdempotencyRepo(): IdempotencyRepo {
  const store = new Map<string, IdempotencyRecord>();
  return {
    get(key: string): IdempotencyRecord | undefined {
      const found = store.get(key);
      return found ? { ...found, response: { ...found.response } } : undefined;
    },
    save(record: IdempotencyRecord): void {
      store.set(record.idempotencyKey, {
        ...record,
        response: { ...record.response },
      });
    },
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fingerprint(req: ReviseDraftRequest): string {
  return JSON.stringify({
    draftId: req.draftId,
    instruction: req.instruction,
    baseRevision: req.baseRevision ?? null,
    actor: req.actor ?? null,
  });
}

function validate(req: unknown): HandlerError | ReviseDraftRequest {
  if (typeof req !== 'object' || req === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const raw = req as Record<string, unknown>;
  if (!isNonEmptyString(raw.draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (raw.idempotencyKey.length > MAX_KEY_LENGTH) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey too long' };
  }
  if (!isNonEmptyString(raw.instruction)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'instruction is required' };
  }
  if (raw.instruction.length > MAX_INSTRUCTION_LENGTH) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'instruction too long' };
  }
  if (raw.baseRevision !== undefined) {
    if (typeof raw.baseRevision !== 'number' || !Number.isInteger(raw.baseRevision) || raw.baseRevision < 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'baseRevision must be a non-negative integer' };
    }
  }
  if (raw.actor !== undefined && !isNonEmptyString(raw.actor)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'actor must be a non-empty string' };
  }
  return {
    draftId: raw.draftId,
    idempotencyKey: raw.idempotencyKey,
    instruction: raw.instruction,
    baseRevision: raw.baseRevision as number | undefined,
    actor: raw.actor as string | undefined,
  };
}

function applyRevision(content: string, instruction: string): string {
  const trimmed = instruction.trim();
  return `${content}\n\n[revised] ${trimmed}`;
}

export function createReviseDraftHandler(deps: ReviseDraftDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return function handler(req: unknown): HandlerResult {
    const validated = validate(req);
    if ('ok' in validated) {
      return validated;
    }
    const input = validated;

    const existing = deps.idempotencyRepo.get(input.idempotencyKey);
    if (existing) {
      if (existing.requestFingerprint !== fingerprint(input)) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENT',
          message: 'idempotencyKey reused with different payload',
        };
      }
      return {
        ok: true,
        data: { ...existing.response, resultKind: 'replayed' },
      };
    }

    const draft = deps.draftRepo.get(input.draftId);
    if (!draft) {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: `draft ${input.draftId} not found` };
    }
    if (input.baseRevision !== undefined && input.baseRevision !== draft.revision) {
      return {
        ok: false,
        code: 'REVISION_CONFLICT',
        message: `expected revision ${input.baseRevision} but found ${draft.revision}`,
      };
    }

    const revisedAt = now().toISOString();
    const nextRevision = draft.revision + 1;
    const nextContent = applyRevision(draft.content, input.instruction);

    deps.draftRepo.save({
      draftId: draft.draftId,
      revision: nextRevision,
      content: nextContent,
      updatedAt: revisedAt,
    });

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: input.idempotencyKey,
      resultKind: 'revised',
      draftId: draft.draftId,
      revision: nextRevision,
      content: nextContent,
      revisedAt,
    };

    deps.idempotencyRepo.save({
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: fingerprint(input),
      response,
    });

    return { ok: true, data: response };
  };
}

export const handler = createReviseDraftHandler({
  draftRepo: createInMemoryDraftRepo(),
  idempotencyRepo: createInMemoryIdempotencyRepo(),
});
