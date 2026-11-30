import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  patch: {
    routeRequired?: boolean;
    note?: string;
  };
  expectedVersion?: number;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  routeRequired: boolean;
  note: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export type HandlerResult = { ok: true; value: ReviseDraftResponse } | HandlerError;

export interface DraftRecord {
  draftId: string;
  version: number;
  routeRequired: boolean;
  note: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | undefined>;
  save(record: DraftRecord): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined>;
  save(record: ReceiptRecord): Promise<void>;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  receiptRepo: ReceiptRepo;
  now?: () => number;
  newId?: () => string;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function fingerprint(req: ReviseDraftRequest): string {
  const patch = req.patch ?? {};
  return JSON.stringify({
    draftId: req.draftId,
    expectedVersion: req.expectedVersion ?? null,
    routeRequired: patch.routeRequired ?? null,
    note: patch.note ?? null,
  });
}

function validate(req: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (typeof req !== 'object' || req === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const r = req as Record<string, unknown>;
  if (!isNonEmptyString(r['draftId'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(r['idempotencyKey'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  const patchRaw = r['patch'];
  if (typeof patchRaw !== 'object' || patchRaw === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must be an object' };
  }
  const patch = patchRaw as Record<string, unknown>;
  const routeRequired = patch['routeRequired'];
  if (routeRequired !== undefined && typeof routeRequired !== 'boolean') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.routeRequired must be boolean' };
  }
  const note = patch['note'];
  if (note !== undefined && typeof note !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch.note must be string' };
  }
  if (routeRequired === undefined && note === undefined) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'patch must contain at least one field' };
  }
  const expectedVersion = r['expectedVersion'];
  if (expectedVersion !== undefined) {
    if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a non-negative integer' };
    }
  }
  return {
    ok: true,
    value: {
      draftId: r['draftId'],
      idempotencyKey: r['idempotencyKey'],
      patch: {
        ...(routeRequired !== undefined ? { routeRequired } : {}),
        ...(note !== undefined ? { note } : {}),
      },
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    },
  };
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? (() => randomUUID());

  return async function handler(req: unknown): Promise<HandlerResult> {
    const parsed = validate(req);
    if (!parsed.ok) {
      return parsed;
    }
    const input = parsed.value;
    const fp = fingerprint(input);

    const existingReceipt = await deps.receiptRepo.findByIdempotencyKey(input.idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.requestFingerprint !== fp) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey reused with different payload',
        };
      }
      return { ok: true, value: existingReceipt.response };
    }

    const draft = await deps.draftRepo.findById(input.draftId);
    if (!draft) {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: 'draft not found' };
    }
    if (input.expectedVersion !== undefined && input.expectedVersion !== draft.version) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: `expected version ${input.expectedVersion} but current is ${draft.version}`,
      };
    }

    const nextRouteRequired = input.patch.routeRequired ?? draft.routeRequired;
    const nextNote = input.patch.note ?? draft.note;
    const changed = nextRouteRequired !== draft.routeRequired || nextNote !== draft.note;

    const updated: DraftRecord = {
      draftId: draft.draftId,
      version: changed ? draft.version + 1 : draft.version,
      routeRequired: nextRouteRequired,
      note: nextNote,
    };
    if (changed) {
      await deps.draftRepo.save(updated);
    }

    const response: ReviseDraftResponse = {
      receiptId: newId(),
      idempotencyKey: input.idempotencyKey,
      resultKind: changed ? 'revised' : 'unchanged',
      draftId: updated.draftId,
      version: updated.version,
      routeRequired: updated.routeRequired,
      note: updated.note,
    };

    await deps.receiptRepo.save({
      receiptId: response.receiptId,
      idempotencyKey: input.idempotencyKey,
      draftId: input.draftId,
      requestFingerprint: fp,
      response,
    });

    return { ok: true, value: response };
  };
}

export function createInMemoryDeps(seed: DraftRecord[] = []): HandlerDeps {
  const drafts = new Map<string, DraftRecord>();
  for (const d of seed) {
    drafts.set(d.draftId, { ...d });
  }
  const receipts = new Map<string, ReceiptRecord>();
  return {
    draftRepo: {
      async findById(draftId: string) {
        const found = drafts.get(draftId);
        return found ? { ...found } : undefined;
      },
      async save(record: DraftRecord) {
        drafts.set(record.draftId, { ...record });
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(key: string) {
        const found = receipts.get(key);
        return found ? { ...found } : undefined;
      },
      async save(record: ReceiptRecord) {
        receipts.set(record.idempotencyKey, { ...record });
      },
    },
  };
}
