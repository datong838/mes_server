import { randomUUID } from 'node:crypto';

export type FormulaDraftStatus = 'draft' | 'revised' | 'published';

export interface FormulaDraft {
  id: string;
  formulaId: string;
  revision: number;
  expression: string;
  status: FormulaDraftStatus;
  updatedAt: string;
}

export interface ReviseDraftInput {
  formulaId: string;
  expression: string;
  expectedRevision: number;
  requestId: string;
}

export interface ReviseDraftResult {
  draft: FormulaDraft;
  idempotent: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResponse =
  | { ok: true; data: ReviseDraftResult }
  | { ok: false; error: HandlerError };

export interface DraftRepo {
  findByFormulaId(formulaId: string): Promise<FormulaDraft | null>;
  save(draft: FormulaDraft): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ReviseDraftResult | null>;
  set(key: string, value: ReviseDraftResult): Promise<void>;
}

export interface HandlerDeps {
  repo: DraftRepo;
  idempotency: IdempotencyStore;
  newId?: () => string;
  now?: () => string;
}

const EXPRESSION_MAX_LENGTH = 4096;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateInput(input: unknown): { ok: true; value: ReviseDraftInput } | { ok: false; error: HandlerError } {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'input must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.formulaId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'formulaId is required' } };
  }
  if (!isNonEmptyString(raw.expression)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'expression is required' } };
  }
  if (raw.expression.length > EXPRESSION_MAX_LENGTH) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `expression exceeds ${EXPRESSION_MAX_LENGTH} chars` } };
  }
  if (typeof raw.expectedRevision !== 'number' || !Number.isInteger(raw.expectedRevision) || raw.expectedRevision < 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'expectedRevision must be a non-negative integer' } };
  }
  if (!isNonEmptyString(raw.requestId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'requestId is required' } };
  }
  return {
    ok: true,
    value: {
      formulaId: raw.formulaId,
      expression: raw.expression,
      expectedRevision: raw.expectedRevision,
      requestId: raw.requestId,
    },
  };
}

function idempotencyKey(input: ReviseDraftInput): string {
  return `formula.reviseDraft:${input.formulaId}:${input.requestId}`;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date().toISOString());

  return async function reviseDraft(input: unknown): Promise<HandlerResponse> {
    const validated = validateInput(input);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    const payload = validated.value;
    const key = idempotencyKey(payload);

    const cached = await deps.idempotency.get(key);
    if (cached !== null) {
      if (cached.draft.expression !== payload.expression) {
        return {
          ok: false,
          error: { code: 'IDEMPOTENCY_CONFLICT', message: 'requestId reused with different expression' },
        };
      }
      return { ok: true, data: { draft: cached.draft, idempotent: true } };
    }

    const existing = await deps.repo.findByFormulaId(payload.formulaId);
    if (existing === null) {
      return { ok: false, error: { code: 'NOT_FOUND', message: `formula ${payload.formulaId} not found` } };
    }
    if (existing.revision !== payload.expectedRevision) {
      return {
        ok: false,
        error: {
          code: 'REVISION_CONFLICT',
          message: `expected revision ${payload.expectedRevision} but current is ${existing.revision}`,
        },
      };
    }

    const revised: FormulaDraft = {
      id: existing.id.length > 0 ? existing.id : newId(),
      formulaId: existing.formulaId,
      revision: existing.revision + 1,
      expression: payload.expression,
      status: 'revised',
      updatedAt: now(),
    };

    await deps.repo.save(revised);
    const result: ReviseDraftResult = { draft: revised, idempotent: false };
    await deps.idempotency.set(key, result);
    return { ok: true, data: result };
  };
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly store = new Map<string, FormulaDraft>();

  constructor(seed: FormulaDraft[] = []) {
    for (const draft of seed) {
      this.store.set(draft.formulaId, draft);
    }
  }

  async findByFormulaId(formulaId: string): Promise<FormulaDraft | null> {
    const found = this.store.get(formulaId);
    return found === undefined ? null : { ...found };
  }

  async save(draft: FormulaDraft): Promise<void> {
    this.store.set(draft.formulaId, { ...draft });
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly store = new Map<string, ReviseDraftResult>();

  async get(key: string): Promise<ReviseDraftResult | null> {
    const found = this.store.get(key);
    return found === undefined ? null : found;
  }

  async set(key: string, value: ReviseDraftResult): Promise<void> {
    this.store.set(key, value);
  }
}
