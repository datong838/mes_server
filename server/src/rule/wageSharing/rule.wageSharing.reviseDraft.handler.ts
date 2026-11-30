import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: WageSharingDraftPatch;
  operatorId: string;
}

export interface WageSharingDraftPatch {
  name?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  rules?: WageSharingRuleLine[];
}

export interface WageSharingRuleLine {
  roleCode: string;
  ratio: number;
}

export interface WageSharingDraft {
  draftId: string;
  version: number;
  name: string;
  effectiveFrom: string;
  effectiveTo: string;
  rules: WageSharingRuleLine[];
  status: 'draft' | 'published';
  updatedAt: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draft: WageSharingDraft;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'DRAFT_NOT_EDITABLE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult =
  | { ok: true; value: ReviseDraftResponse }
  | { ok: false; error: HandlerError };

export interface DraftRepo {
  findById(draftId: string): Promise<WageSharingDraft | undefined>;
  save(draft: WageSharingDraft): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReviseDraftResponse | undefined>;
  save(key: string, response: ReviseDraftResponse): Promise<void>;
}

export interface Clock {
  now(): string;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  newId: () => string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isValidIsoDate(v: string): boolean {
  if (!ISO_DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function validateRules(rules: unknown): WageSharingRuleLine[] | HandlerError {
  if (!Array.isArray(rules) || rules.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'patch.rules must be a non-empty array' };
  }
  const seen = new Set<string>();
  const out: WageSharingRuleLine[] = [];
  let sum = 0;
  for (const raw of rules) {
    if (typeof raw !== 'object' || raw === null) {
      return { code: 'INVALID_ARGUMENT', message: 'patch.rules entries must be objects' };
    }
    const line = raw as Record<string, unknown>;
    if (!isNonEmptyString(line.roleCode)) {
      return { code: 'INVALID_ARGUMENT', message: 'patch.rules[].roleCode must be a non-empty string' };
    }
    if (seen.has(line.roleCode)) {
      return { code: 'INVALID_ARGUMENT', message: `duplicate roleCode: ${line.roleCode}` };
    }
    seen.add(line.roleCode);
    if (typeof line.ratio !== 'number' || !Number.isFinite(line.ratio) || line.ratio < 0 || line.ratio > 1) {
      return { code: 'INVALID_ARGUMENT', message: 'patch.rules[].ratio must be a number in [0,1]' };
    }
    sum += line.ratio;
    out.push({ roleCode: line.roleCode, ratio: line.ratio });
  }
  if (Math.abs(sum - 1) > 1e-6) {
    return { code: 'INVALID_ARGUMENT', message: 'patch.rules ratios must sum to 1' };
  }
  return out;
}

function validatePatch(patch: unknown): WageSharingDraftPatch | HandlerError {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    return { code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }
  const p = patch as Record<string, unknown>;
  const out: WageSharingDraftPatch = {};
  if (p.name !== undefined) {
    if (!isNonEmptyString(p.name)) {
      return { code: 'INVALID_ARGUMENT', message: 'patch.name must be a non-empty string' };
    }
    out.name = p.name;
  }
  if (p.effectiveFrom !== undefined) {
    if (typeof p.effectiveFrom !== 'string' || !isValidIsoDate(p.effectiveFrom)) {
      return { code: 'INVALID_ARGUMENT', message: 'patch.effectiveFrom must be YYYY-MM-DD' };
    }
    out.effectiveFrom = p.effectiveFrom;
  }
  if (p.effectiveTo !== undefined) {
    if (typeof p.effectiveTo !== 'string' || !isValidIsoDate(p.effectiveTo)) {
      return { code: 'INVALID_ARGUMENT', message: 'patch.effectiveTo must be YYYY-MM-DD' };
    }
    out.effectiveTo = p.effectiveTo;
  }
  if (p.rules !== undefined) {
    const rules = validateRules(p.rules);
    if ('code' in rules) return rules;
    out.rules = rules;
  }
  if (Object.keys(out).length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' };
  }
  return out;
}

function validateRequest(req: unknown): ReviseDraftRequest | HandlerError {
  if (typeof req !== 'object' || req === null || Array.isArray(req)) {
    return { code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const r = req as Record<string, unknown>;
  if (!isNonEmptyString(r.draftId)) {
    return { code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(r.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!isNonEmptyString(r.operatorId)) {
    return { code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (typeof r.expectedVersion !== 'number' || !Number.isInteger(r.expectedVersion) || r.expectedVersion < 1) {
    return { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' };
  }
  const patch = validatePatch(r.patch);
  if ('code' in patch) return patch;
  return {
    draftId: r.draftId,
    idempotencyKey: r.idempotencyKey,
    operatorId: r.operatorId,
    expectedVersion: r.expectedVersion,
    patch,
  };
}

function applyPatch(draft: WageSharingDraft, patch: WageSharingDraftPatch): WageSharingDraft {
  return {
    ...draft,
    name: patch.name ?? draft.name,
    effectiveFrom: patch.effectiveFrom ?? draft.effectiveFrom,
    effectiveTo: patch.effectiveTo ?? draft.effectiveTo,
    rules: patch.rules ? patch.rules.map((r) => ({ ...r })) : draft.rules.map((r) => ({ ...r })),
  };
}

function sameDraft(a: WageSharingDraft, b: WageSharingDraft): boolean {
  return (
    a.name === b.name &&
    a.effectiveFrom === b.effectiveFrom &&
    a.effectiveTo === b.effectiveTo &&
    a.rules.length === b.rules.length &&
    a.rules.every((r, i) => r.roleCode === b.rules[i]!.roleCode && r.ratio === b.rules[i]!.ratio)
  );
}

export function createHandler(deps: HandlerDeps) {
  return async function handler(req: unknown): Promise<HandlerResult> {
    const parsed = validateRequest(req);
    if ('code' in parsed) {
      return { ok: false, error: parsed };
    }

    const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(parsed.idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.draft.draftId !== parsed.draftId) {
        return {
          ok: false,
          error: { code: 'IDEMPOTENCY_CONFLICT', message: 'idempotencyKey already used for another draft' },
        };
      }
      return { ok: true, value: existingReceipt };
    }

    const draft = await deps.draftRepo.findById(parsed.draftId);
    if (!draft) {
      return { ok: false, error: { code: 'DRAFT_NOT_FOUND', message: `draft ${parsed.draftId} not found` } };
    }
    if (draft.status !== 'draft') {
      return { ok: false, error: { code: 'DRAFT_NOT_EDITABLE', message: 'only draft status can be revised' } };
    }
    if (draft.version !== parsed.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `expected version ${parsed.expectedVersion} but current is ${draft.version}`,
        },
      };
    }

    const patched = applyPatch(draft, parsed.patch);
    if (patched.effectiveFrom > patched.effectiveTo) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'effectiveFrom must be <= effectiveTo' } };
    }

    const unchanged = sameDraft(draft, patched);
    const now = deps.clock.now();
    const nextDraft: WageSharingDraft = unchanged
      ? draft
      : { ...patched, version: draft.version + 1, updatedAt: now };

    if (!unchanged) {
      await deps.draftRepo.save(nextDraft);
    }

    const response: ReviseDraftResponse = {
      receiptId: deps.newId(),
      idempotencyKey: parsed.idempotencyKey,
      resultKind: unchanged ? 'unchanged' : 'revised',
      draft: nextDraft,
    };
    await deps.receiptRepo.save(parsed.idempotencyKey, response);
    return { ok: true, value: response };
  };
}

export function createInMemoryDeps(seed: WageSharingDraft[] = []): HandlerDeps {
  const drafts = new Map<string, WageSharingDraft>();
  for (const d of seed) drafts.set(d.draftId, d);
  const receipts = new Map<string, ReviseDraftResponse>();
  return {
    draftRepo: {
      async findById(draftId) {
        return drafts.get(draftId);
      },
      async save(draft) {
        drafts.set(draft.draftId, draft);
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(key) {
        return receipts.get(key);
      },
      async save(key, response) {
        receipts.set(key, response);
      },
    },
    clock: { now: () => new Date().toISOString() },
    newId: () => randomUUID(),
  };
}

export const handler = createHandler(createInMemoryDeps());
