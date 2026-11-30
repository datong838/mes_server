import { randomUUID } from 'node:crypto';

/**
 * rule.quality_resolver.reviseDraft
 *
 * Revises an existing quality-resolver draft. The draft is identified by
 * `draftId`; a revision carries the new payload plus an optimistic-concurrency
 * `expectedVersion`. Revisions are idempotent on `idempotencyKey`: replaying the
 * same key returns the original receipt instead of creating a new revision.
 */

export interface ReviseDraftRequest {
  draftId: string;
  expectedVersion: number;
  idempotencyKey: string;
  payload: ReviseDraftPayload;
  actor?: string;
}

export interface ReviseDraftPayload {
  name?: string;
  description?: string;
  rules?: ReviseDraftRule[];
}

export interface ReviseDraftRule {
  ruleId: string;
  expression: string;
  enabled?: boolean;
}

export interface ReviseDraftReceipt {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revised' | 'replayed';
  draftId: string;
  version: number;
  revisedAt: string;
}

export type ReviseDraftResponse =
  | { ok: true; receipt: ReviseDraftReceipt }
  | { ok: false; error: ReviseDraftError };

export interface ReviseDraftError {
  code: ReviseDraftErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type ReviseDraftErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface DraftRecord {
  draftId: string;
  version: number;
  name: string;
  description: string;
  rules: ReviseDraftRule[];
  updatedAt: string;
}

export interface ReviseDraftRepo {
  findDraft(draftId: string): Promise<DraftRecord | null>;
  findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<ReviseDraftReceipt | null>;
  saveRevision(
    draftId: string,
    expectedVersion: number,
    next: DraftRecord,
    receipt: ReviseDraftReceipt,
  ): Promise<void>;
}

export interface ReviseDraftDeps {
  repo: ReviseDraftRepo;
  newId?: () => string;
  now?: () => Date;
}

export type ReviseDraftHandler = (
  req: ReviseDraftRequest,
) => Promise<ReviseDraftResponse>;

const MAX_NAME_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_RULES = 200;
const MAX_EXPRESSION_LENGTH = 4000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string, details?: Record<string, unknown>): ReviseDraftResponse {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

function validateRule(raw: unknown, index: number): ReviseDraftRule | ReviseDraftResponse {
  if (!isPlainObject(raw)) {
    return invalid(`payload.rules[${index}] must be an object`);
  }
  const ruleId = raw['ruleId'];
  const expression = raw['expression'];
  const enabled = raw['enabled'];
  if (!isNonEmptyString(ruleId)) {
    return invalid(`payload.rules[${index}].ruleId must be a non-empty string`);
  }
  if (!isNonEmptyString(expression)) {
    return invalid(`payload.rules[${index}].expression must be a non-empty string`);
  }
  if (expression.length > MAX_EXPRESSION_LENGTH) {
    return invalid(`payload.rules[${index}].expression exceeds ${MAX_EXPRESSION_LENGTH} chars`);
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    return invalid(`payload.rules[${index}].enabled must be a boolean`);
  }
  const rule: ReviseDraftRule = { ruleId, expression };
  if (typeof enabled === 'boolean') {
    rule.enabled = enabled;
  }
  return rule;
}

function validatePayload(raw: unknown): ReviseDraftPayload | ReviseDraftResponse {
  if (!isPlainObject(raw)) {
    return invalid('payload must be an object');
  }
  const payload: ReviseDraftPayload = {};

  const name = raw['name'];
  if (name !== undefined) {
    if (typeof name !== 'string' || name.trim().length === 0) {
      return invalid('payload.name must be a non-empty string when provided');
    }
    if (name.length > MAX_NAME_LENGTH) {
      return invalid(`payload.name exceeds ${MAX_NAME_LENGTH} chars`);
    }
    payload.name = name;
  }

  const description = raw['description'];
  if (description !== undefined) {
    if (typeof description !== 'string') {
      return invalid('payload.description must be a string when provided');
    }
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      return invalid(`payload.description exceeds ${MAX_DESCRIPTION_LENGTH} chars`);
    }
    payload.description = description;
  }

  const rules = raw['rules'];
  if (rules !== undefined) {
    if (!Array.isArray(rules)) {
      return invalid('payload.rules must be an array when provided');
    }
    if (rules.length > MAX_RULES) {
      return invalid(`payload.rules exceeds ${MAX_RULES} entries`);
    }
    const parsed: ReviseDraftRule[] = [];
    for (let i = 0; i < rules.length; i += 1) {
      const result = validateRule(rules[i], i);
      if (isReviseDraftResponse(result)) {
        return result;
      }
      parsed.push(result);
    }
    payload.rules = parsed;
  }

  if (
    payload.name === undefined &&
    payload.description === undefined &&
    payload.rules === undefined
  ) {
    return invalid('payload must contain at least one of name, description, rules');
  }

  return payload;
}

function isReviseDraftResponse<T>(value: T | ReviseDraftResponse): value is ReviseDraftResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { ok?: unknown }).ok === false
  );
}

function validate(req: unknown): ReviseDraftRequest | ReviseDraftResponse {
  if (!isPlainObject(req)) {
    return invalid('request must be an object');
  }

  const draftId = req['draftId'];
  if (!isNonEmptyString(draftId)) {
    return invalid('draftId must be a non-empty string');
  }

  const expectedVersion = req['expectedVersion'];
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isInteger(expectedVersion) ||
    expectedVersion < 0
  ) {
    return invalid('expectedVersion must be a non-negative integer');
  }

  const idempotencyKey = req['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey)) {
    return invalid('idempotencyKey must be a non-empty string');
  }

  const payload = validatePayload(req['payload']);
  if (isReviseDraftResponse(payload)) {
    return payload;
  }

  const actor = req['actor'];
  if (actor !== undefined && typeof actor !== 'string') {
    return invalid('actor must be a string when provided');
  }

  const validated: ReviseDraftRequest = {
    draftId,
    expectedVersion,
    idempotencyKey,
    payload,
  };
  if (typeof actor === 'string') {
    validated.actor = actor;
  }
  return validated;
}

export function createReviseDraftHandler(deps: ReviseDraftDeps): ReviseDraftHandler {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function reviseDraft(req: ReviseDraftRequest): Promise<ReviseDraftResponse> {
    const validated = validate(req);
    if (isReviseDraftResponse(validated)) {
      return validated;
    }

    const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(
      validated.idempotencyKey,
    );
    if (existingReceipt !== null) {
      if (existingReceipt.draftId !== validated.draftId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey was already used for a different draft',
            details: { draftId: existingReceipt.draftId },
          },
        };
      }
      return {
        ok: true,
        receipt: { ...existingReceipt, resultKind: 'replayed' },
      };
    }

    const draft = await deps.repo.findDraft(validated.draftId);
    if (draft === null) {
      return {
        ok: false,
        error: {
          code: 'DRAFT_NOT_FOUND',
          message: `draft ${validated.draftId} not found`,
          details: { draftId: validated.draftId },
        },
      };
    }

    if (draft.version !== validated.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'expectedVersion does not match current draft version',
          details: { expectedVersion: validated.expectedVersion, actualVersion: draft.version },
        },
      };
    }

    const revisedAt = now().toISOString();
    const nextVersion = draft.version + 1;
    const next: DraftRecord = {
      draftId: draft.draftId,
      version: nextVersion,
      name: validated.payload.name ?? draft.name,
      description: validated.payload.description ?? draft.description,
      rules: validated.payload.rules ?? draft.rules,
      updatedAt: revisedAt,
    };

    const receipt: ReviseDraftReceipt = {
      receiptId: newId(),
      idempotencyKey: validated.idempotencyKey,
      resultKind: 'revised',
      draftId: draft.draftId,
      version: nextVersion,
      revisedAt,
    };

    await deps.repo.saveRevision(draft.draftId, validated.expectedVersion, next, receipt);

    return { ok: true, receipt };
  };
}

export function createInMemoryReviseDraftRepo(seed: DraftRecord[] = []): ReviseDraftRepo {
  const drafts = new Map<string, DraftRecord>();
  for (const draft of seed) {
    drafts.set(draft.draftId, { ...draft, rules: [...draft.rules] });
  }
  const receipts = new Map<string, ReviseDraftReceipt>();

  return {
    async findDraft(draftId: string): Promise<DraftRecord | null> {
      const found = drafts.get(draftId);
      if (found === undefined) {
        return null;
      }
      return { ...found, rules: [...found.rules] };
    },
    async findReceiptByIdempotencyKey(
      idempotencyKey: string,
    ): Promise<ReviseDraftReceipt | null> {
      const found = receipts.get(idempotencyKey);
      return found === undefined ? null : { ...found };
    },
    async saveRevision(
      draftId: string,
      expectedVersion: number,
      next: DraftRecord,
      receipt: ReviseDraftReceipt,
    ): Promise<void> {
      const current = drafts.get(draftId);
      if (current === undefined) {
        throw new Error(`draft ${draftId} disappeared during revision`);
      }
      if (current.version !== expectedVersion) {
        throw new Error(`version conflict on draft ${draftId}`);
      }
      drafts.set(draftId, { ...next, rules: [...next.rules] });
      receipts.set(receipt.idempotencyKey, { ...receipt });
    },
  };
}
