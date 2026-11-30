import { randomUUID } from 'node:crypto';

export interface ReviseDraftRequest {
  routeId: string;
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    name?: string;
    stops?: Array<{ stopId: string; sequence: number; plannedAt?: string }>;
    note?: string;
  };
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'revised' | 'replayed';
  routeId: string;
  draftId: string;
  version: number;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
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
  routeId: string;
  draftId: string;
  version: number;
  name: string;
  stops: Array<{ stopId: string; sequence: number; plannedAt?: string }>;
  note: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  fingerprint: string;
  response: ReviseDraftResponse;
}

export interface ReviseDraftRepo {
  findDraft(routeId: string, draftId: string): Promise<DraftRecord | undefined>;
  saveDraft(record: DraftRecord): Promise<void>;
  findIdempotency(key: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryReviseDraftRepo implements ReviseDraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  private draftKey(routeId: string, draftId: string): string {
    return `${routeId}::${draftId}`;
  }

  async findDraft(routeId: string, draftId: string): Promise<DraftRecord | undefined> {
    const found = this.drafts.get(this.draftKey(routeId, draftId));
    if (found === undefined) {
      return undefined;
    }
    return {
      routeId: found.routeId,
      draftId: found.draftId,
      version: found.version,
      name: found.name,
      stops: found.stops.map((s) => ({ ...s })),
      note: found.note,
    };
  }

  async saveDraft(record: DraftRecord): Promise<void> {
    this.drafts.set(this.draftKey(record.routeId, record.draftId), {
      routeId: record.routeId,
      draftId: record.draftId,
      version: record.version,
      name: record.name,
      stops: record.stops.map((s) => ({ ...s })),
      note: record.note,
    });
  }

  async findIdempotency(key: string): Promise<IdempotencyRecord | undefined> {
    const found = this.idempotency.get(key);
    if (found === undefined) {
      return undefined;
    }
    return {
      idempotencyKey: found.idempotencyKey,
      fingerprint: found.fingerprint,
      response: { ...found.response },
    };
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.idempotencyKey, {
      idempotencyKey: record.idempotencyKey,
      fingerprint: record.fingerprint,
      response: { ...record.response },
    });
  }
}

export interface ReviseDraftDeps {
  repo: ReviseDraftRepo;
  now?: () => Date;
  newId?: () => string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function normalizeStops(
  stops: Array<{ stopId: string; sequence: number; plannedAt?: string }>,
): Array<{ stopId: string; sequence: number; plannedAt?: string }> {
  return stops.map((s) => {
    const item: { stopId: string; sequence: number; plannedAt?: string } = {
      stopId: s.stopId,
      sequence: s.sequence,
    };
    if (s.plannedAt !== undefined) {
      item.plannedAt = s.plannedAt;
    }
    return item;
  });
}

function validateRequest(input: unknown): HandlerResult | ReviseDraftRequest {
  if (!isPlainObject(input)) {
    return fail('INVALID_ARGUMENT', 'request must be an object');
  }
  const routeId = input['routeId'];
  const draftId = input['draftId'];
  const idempotencyKey = input['idempotencyKey'];
  const expectedVersion = input['expectedVersion'];
  const patch = input['patch'];

  if (!isNonEmptyString(routeId)) {
    return fail('INVALID_ARGUMENT', 'routeId is required');
  }
  if (!isNonEmptyString(draftId)) {
    return fail('INVALID_ARGUMENT', 'draftId is required');
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return fail('INVALID_ARGUMENT', 'expectedVersion must be a non-negative integer');
  }
  if (!isPlainObject(patch)) {
    return fail('INVALID_ARGUMENT', 'patch must be an object');
  }

  const name = patch['name'];
  const note = patch['note'];
  const stops = patch['stops'];

  if (name !== undefined && typeof name !== 'string') {
    return fail('INVALID_ARGUMENT', 'patch.name must be a string');
  }
  if (note !== undefined && typeof note !== 'string') {
    return fail('INVALID_ARGUMENT', 'patch.note must be a string');
  }

  let normalizedStops: Array<{ stopId: string; sequence: number; plannedAt?: string }> | undefined;
  if (stops !== undefined) {
    if (!Array.isArray(stops)) {
      return fail('INVALID_ARGUMENT', 'patch.stops must be an array');
    }
    const parsed: Array<{ stopId: string; sequence: number; plannedAt?: string }> = [];
    for (const raw of stops) {
      if (!isPlainObject(raw)) {
        return fail('INVALID_ARGUMENT', 'patch.stops item must be an object');
      }
      const stopId = raw['stopId'];
      const sequence = raw['sequence'];
      const plannedAt = raw['plannedAt'];
      if (!isNonEmptyString(stopId)) {
        return fail('INVALID_ARGUMENT', 'patch.stops[].stopId is required');
      }
      if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 0) {
        return fail('INVALID_ARGUMENT', 'patch.stops[].sequence must be a non-negative integer');
      }
      if (plannedAt !== undefined && typeof plannedAt !== 'string') {
        return fail('INVALID_ARGUMENT', 'patch.stops[].plannedAt must be a string');
      }
      const item: { stopId: string; sequence: number; plannedAt?: string } = { stopId, sequence };
      if (plannedAt !== undefined) {
        item.plannedAt = plannedAt;
      }
      parsed.push(item);
    }
    normalizedStops = parsed;
  }

  const request: ReviseDraftRequest = {
    routeId,
    draftId,
    idempotencyKey,
    expectedVersion,
    patch: {},
  };
  if (name !== undefined) {
    request.patch.name = name;
  }
  if (note !== undefined) {
    request.patch.note = note;
  }
  if (normalizedStops !== undefined) {
    request.patch.stops = normalizedStops;
  }
  return request;
}

function buildFingerprint(request: ReviseDraftRequest): string {
  const patch = request.patch;
  const stops = patch.stops === undefined ? null : normalizeStops(patch.stops);
  return JSON.stringify({
    routeId: request.routeId,
    draftId: request.draftId,
    expectedVersion: request.expectedVersion,
    name: patch.name ?? null,
    note: patch.note ?? null,
    stops,
  });
}

export function createReviseDraftHandler(deps: ReviseDraftDeps) {
  const now: () => Date = deps.now ?? (() => new Date());
  const newId: () => string = deps.newId ?? randomUUID;

  return async function reviseDraftHandler(input: unknown): Promise<HandlerResult> {
    const validated = validateRequest(input);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerError;
    }
    const request = validated as ReviseDraftRequest;

    try {
      const fingerprint = buildFingerprint(request);

      const existingIdem = await deps.repo.findIdempotency(request.idempotencyKey);
      if (existingIdem !== undefined) {
        if (existingIdem.fingerprint !== fingerprint) {
          return fail(
            'IDEMPOTENCY_CONFLICT',
            'idempotencyKey reused with a different request payload',
          );
        }
        return {
          ok: true,
          data: { ...existingIdem.response, resultKind: 'replayed' },
        };
      }

      const draft = await deps.repo.findDraft(request.routeId, request.draftId);
      if (draft === undefined) {
        return fail('NOT_FOUND', 'draft not found');
      }

      if (draft.version !== request.expectedVersion) {
        return fail(
          'VERSION_CONFLICT',
          `expected version ${request.expectedVersion} but current is ${draft.version}`,
        );
      }

      const nextVersion = draft.version + 1;
      const nextDraft: DraftRecord = {
        routeId: draft.routeId,
        draftId: draft.draftId,
        version: nextVersion,
        name: request.patch.name !== undefined ? request.patch.name : draft.name,
        stops:
          request.patch.stops !== undefined
            ? normalizeStops(request.patch.stops)
            : normalizeStops(draft.stops),
        note: request.patch.note !== undefined ? request.patch.note : draft.note,
      };

      await deps.repo.saveDraft(nextDraft);

      const response: ReviseDraftResponse = {
        receiptId: newId(),
        idempotencyKey: request.idempotencyKey,
        resultKind: 'revised',
        routeId: nextDraft.routeId,
        draftId: nextDraft.draftId,
        version: nextDraft.version,
      };

      await deps.repo.saveIdempotency({
        idempotencyKey: request.idempotencyKey,
        fingerprint,
        response,
      });

      void now();
      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export const defaultRepo = new InMemoryReviseDraftRepo();
export const handler = createReviseDraftHandler({ repo: defaultRepo });
