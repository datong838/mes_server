export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRule {
  effect: 'allow' | 'deny';
  action: string;
  resource: string;
}

export interface ReviseDraftPatch {
  name?: string;
  description?: string;
  rules?: ReadonlyArray<ReviseDraftRule>;
}

export interface ReviseDraftRequest {
  draftId: string;
  expectedVersion: number;
  patch: ReviseDraftPatch;
  idempotencyKey: string;
  actorId: string;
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
  | 'INVALID_REQUEST'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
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

export interface DraftRecord {
  draftId: string;
  version: number;
  name: string;
  description: string;
  rules: ReadonlyArray<ReviseDraftRule>;
  updatedAt: string;
}

export interface DraftRepo {
  get(draftId: string): DraftRecord | undefined;
  save(record: DraftRecord): void;
}

export interface ReceiptRepo {
  get(idempotencyKey: string): ReviseDraftResponse | undefined;
  save(idempotencyKey: string, response: ReviseDraftResponse): void;
}

export interface HandlerDeps {
  drafts: DraftRepo;
  receipts: ReceiptRepo;
  now: () => Date;
  newId: () => string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRule(raw: unknown): ReviseDraftRule | HandlerError {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'patch.rules[] must be an object' };
  }
  const effect = raw['effect'];
  const action = raw['action'];
  const resource = raw['resource'];
  if (effect !== 'allow' && effect !== 'deny') {
    return { ok: false, code: 'INVALID_REQUEST', message: "patch.rules[].effect must be 'allow' or 'deny'" };
  }
  if (!isNonEmptyString(action)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'patch.rules[].action must be a non-empty string' };
  }
  if (!isNonEmptyString(resource)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'patch.rules[].resource must be a non-empty string' };
  }
  return { effect, action, resource };
}

function parsePatch(raw: unknown): ReviseDraftPatch | HandlerError {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'patch must be an object' };
  }
  const patch: ReviseDraftPatch = {};
  const name = raw['name'];
  if (name !== undefined) {
    if (typeof name !== 'string') {
      return { ok: false, code: 'INVALID_REQUEST', message: 'patch.name must be a string' };
    }
    patch.name = name;
  }
  const description = raw['description'];
  if (description !== undefined) {
    if (typeof description !== 'string') {
      return { ok: false, code: 'INVALID_REQUEST', message: 'patch.description must be a string' };
    }
    patch.description = description;
  }
  const rules = raw['rules'];
  if (rules !== undefined) {
    if (!Array.isArray(rules)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'patch.rules must be an array' };
    }
    const parsed: ReviseDraftRule[] = [];
    for (const item of rules) {
      const rule = parseRule(item);
      if ('ok' in rule && rule.ok === false) {
        return rule;
      }
      parsed.push(rule as ReviseDraftRule);
    }
    patch.rules = parsed;
  }
  if (patch.name === undefined && patch.description === undefined && patch.rules === undefined) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'patch must contain at least one field' };
  }
  return patch;
}

export function validateRequest(raw: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'request body must be an object' };
  }
  const draftId = raw['draftId'];
  if (!isNonEmptyString(draftId)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'draftId must be a non-empty string' };
  }
  const expectedVersion = raw['expectedVersion'];
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'expectedVersion must be a non-negative integer' };
  }
  const idempotencyKey = raw['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'idempotencyKey must be a non-empty string' };
  }
  const actorId = raw['actorId'];
  if (!isNonEmptyString(actorId)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'actorId must be a non-empty string' };
  }
  const patch = parsePatch(raw['patch']);
  if ('ok' in patch && patch.ok === false) {
    return patch;
  }
  return {
    ok: true,
    value: {
      draftId,
      expectedVersion,
      patch: patch as ReviseDraftPatch,
      idempotencyKey,
      actorId,
    },
  };
}

function rulesEqual(
  a: ReadonlyArray<ReviseDraftRule>,
  b: ReadonlyArray<ReviseDraftRule>,
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left === undefined || right === undefined) {
      return false;
    }
    if (left.effect !== right.effect || left.action !== right.action || left.resource !== right.resource) {
      return false;
    }
  }
  return true;
}

function applyPatch(current: DraftRecord, patch: ReviseDraftPatch): DraftRecord {
  const nextName = patch.name !== undefined ? patch.name : current.name;
  const nextDescription = patch.description !== undefined ? patch.description : current.description;
  const nextRules = patch.rules !== undefined ? patch.rules : current.rules;
  return {
    draftId: current.draftId,
    version: current.version,
    name: nextName,
    description: nextDescription,
    rules: nextRules,
    updatedAt: current.updatedAt,
  };
}

function isUnchanged(current: DraftRecord, next: DraftRecord): boolean {
  return (
    current.name === next.name &&
    current.description === next.description &&
    rulesEqual(current.rules, next.rules)
  );
}

export function reviseDraft(raw: unknown, deps: HandlerDeps): HandlerResult {
  const validated = validateRequest(raw);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as HandlerError;
  }
  const request = (validated as { ok: true; value: ReviseDraftRequest }).value;

  const existingReceipt = deps.receipts.get(request.idempotencyKey);
  if (existingReceipt !== undefined) {
    return { ok: true, data: existingReceipt };
  }

  const current = deps.drafts.get(request.draftId);
  if (current === undefined) {
    return { ok: false, code: 'DRAFT_NOT_FOUND', message: `draft ${request.draftId} not found` };
  }
  if (current.version !== request.expectedVersion) {
    return {
      ok: false,
      code: 'VERSION_CONFLICT',
      message: `expected version ${request.expectedVersion} but current is ${current.version}`,
    };
  }

  const now = deps.now();
  const revisedAt = now.toISOString();
  const candidate = applyPatch(current, request.patch);
  const unchanged = isUnchanged(current, candidate);

  const nextVersion = unchanged ? current.version : current.version + 1;
  const savedRecord: DraftRecord = {
    draftId: candidate.draftId,
    version: nextVersion,
    name: candidate.name,
    description: candidate.description,
    rules: candidate.rules,
    updatedAt: revisedAt,
  };
  deps.drafts.save(savedRecord);

  const response: ReviseDraftResponse = {
    receiptId: deps.newId(),
    idempotencyKey: request.idempotencyKey,
    resultKind: unchanged ? 'unchanged' : 'revised',
    draftId: savedRecord.draftId,
    version: savedRecord.version,
    revisedAt,
  };
  deps.receipts.save(request.idempotencyKey, response);
  return { ok: true, data: response };
}

export function createInMemoryDeps(): HandlerDeps {
  const drafts = new Map<string, DraftRecord>();
  const receipts = new Map<string, ReviseDraftResponse>();
  let counter = 0;
  return {
    drafts: {
      get(draftId: string): DraftRecord | undefined {
        return drafts.get(draftId);
      },
      save(record: DraftRecord): void {
        drafts.set(record.draftId, record);
      },
    },
    receipts: {
      get(idempotencyKey: string): ReviseDraftResponse | undefined {
        return receipts.get(idempotencyKey);
      },
      save(idempotencyKey: string, response: ReviseDraftResponse): void {
        receipts.set(idempotencyKey, response);
      },
    },
    now: () => new Date(),
    newId: () => {
      counter += 1;
      return `receipt-${counter}`;
    },
  };
}

export function handler(raw: unknown, deps: HandlerDeps = createInMemoryDeps()): HandlerResult {
  try {
    return reviseDraft(raw, deps);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unexpected error';
    return { ok: false, code: 'INTERNAL_ERROR', message };
  }
}

export default handler;
