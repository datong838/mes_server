import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'replayed';

export interface ReviseDraftRequest {
  /** 目标草稿 id（必填，非空字符串） */
  draftId: string;
  /** 幂等键（必填，非空字符串） */
  idempotencyKey: string;
  /** 修订后的报表内容（必填对象） */
  payload: Record<string, unknown>;
  /** 修订说明（可选） */
  note?: string;
  /** 期望的草稿版本号（可选，乐观并发控制） */
  expectedVersion?: number;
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
  id: string;
  version: number;
  payload: Record<string, unknown>;
  note?: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface ReportRepo {
  getDraft(draftId: string): DraftRecord | undefined;
  saveDraft(draft: DraftRecord): void;
  getIdempotency(key: string): IdempotencyRecord | undefined;
  saveIdempotency(record: IdempotencyRecord): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneJson(value: Record<string, unknown>): Record<string, unknown> {
  const encoded = JSON.stringify(value);
  if (typeof encoded !== 'string') {
    return {};
  }
  const parsed: unknown = JSON.parse(encoded);
  if (isPlainObject(parsed)) {
    return parsed;
  }
  return {};
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) {
    const items = value.map((item: unknown) => stableSerialize(item));
    return `[${items.join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key])}`);
    return `{${parts.join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  return typeof encoded === 'string' ? encoded : 'null';
}

function fingerprintOf(req: ReviseDraftRequest): string {
  const canonical: Record<string, unknown> = {
    draftId: req.draftId,
    payload: req.payload,
    note: typeof req.note === 'undefined' ? null : req.note,
    expectedVersion: typeof req.expectedVersion === 'undefined' ? null : req.expectedVersion,
  };
  return stableSerialize(canonical);
}

export class InMemoryReportRepo implements ReportRepo {
  private readonly drafts = new Map<string, DraftRecord>();

  private readonly idempotency = new Map<string, IdempotencyRecord>();

  getDraft(draftId: string): DraftRecord | undefined {
    const record = this.drafts.get(draftId);
    if (typeof record === 'undefined') {
      return undefined;
    }
    const copy: DraftRecord = {
      id: record.id,
      version: record.version,
      payload: cloneJson(record.payload),
      updatedAt: record.updatedAt,
    };
    if (typeof record.note !== 'undefined') {
      copy.note = record.note;
    }
    return copy;
  }

  saveDraft(draft: DraftRecord): void {
    const copy: DraftRecord = {
      id: draft.id,
      version: draft.version,
      payload: cloneJson(draft.payload),
      updatedAt: draft.updatedAt,
    };
    if (typeof draft.note !== 'undefined') {
      copy.note = draft.note;
    }
    this.drafts.set(draft.id, copy);
  }

  getIdempotency(key: string): IdempotencyRecord | undefined {
    const record = this.idempotency.get(key);
    if (typeof record === 'undefined') {
      return undefined;
    }
    return {
      idempotencyKey: record.idempotencyKey,
      requestFingerprint: record.requestFingerprint,
      response: { ...record.response },
    };
  }

  saveIdempotency(record: IdempotencyRecord): void {
    this.idempotency.set(record.idempotencyKey, {
      idempotencyKey: record.idempotencyKey,
      requestFingerprint: record.requestFingerprint,
      response: { ...record.response },
    });
  }
}

export function validateRequest(raw: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'request body must be a non-null object' };
  }

  const draftIdRaw = raw['draftId'];
  if (typeof draftIdRaw !== 'string' || draftIdRaw.trim() === '') {
    return { ok: false, code: 'INVALID_REQUEST', message: 'draftId is required and must be a non-empty string' };
  }

  const idempotencyKeyRaw = raw['idempotencyKey'];
  if (typeof idempotencyKeyRaw !== 'string' || idempotencyKeyRaw.trim() === '') {
    return { ok: false, code: 'INVALID_REQUEST', message: 'idempotencyKey is required and must be a non-empty string' };
  }

  const payloadRaw = raw['payload'];
  if (!isPlainObject(payloadRaw)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'payload is required and must be a non-null object' };
  }

  const noteRaw = raw['note'];
  let note: string | undefined;
  if (typeof noteRaw !== 'undefined') {
    if (typeof noteRaw !== 'string') {
      return { ok: false, code: 'INVALID_REQUEST', message: 'note must be a string when provided' };
    }
    note = noteRaw;
  }

  const expectedVersionRaw = raw['expectedVersion'];
  let expectedVersion: number | undefined;
  if (typeof expectedVersionRaw !== 'undefined') {
    if (typeof expectedVersionRaw !== 'number' || !Number.isInteger(expectedVersionRaw) || expectedVersionRaw < 1) {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'expectedVersion must be a positive integer when provided',
      };
    }
    expectedVersion = expectedVersionRaw;
  }

  const value: ReviseDraftRequest = {
    draftId: draftIdRaw.trim(),
    idempotencyKey: idempotencyKeyRaw.trim(),
    payload: cloneJson(payloadRaw),
  };
  if (typeof note !== 'undefined') {
    value.note = note;
  }
  if (typeof expectedVersion !== 'undefined') {
    value.expectedVersion = expectedVersion;
  }

  return { ok: true, value };
}

export interface ReviseDraftServiceDeps {
  repo: ReportRepo;
  now: () => Date;
  newId: () => string;
}

export class ReviseDraftService {
  private readonly repo: ReportRepo;

  private readonly now: () => Date;

  private readonly newId: () => string;

  constructor(deps: Partial<ReviseDraftServiceDeps> = {}) {
    this.repo = deps.repo ?? new InMemoryReportRepo();
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  revise(req: ReviseDraftRequest): HandlerResult {
    const fingerprint = fingerprintOf(req);

    const existing = this.repo.getIdempotency(req.idempotencyKey);
    if (typeof existing !== 'undefined') {
      if (existing.requestFingerprint !== fingerprint) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: `idempotencyKey '${req.idempotencyKey}' was already used with a different request payload`,
        };
      }
      return { ok: true, data: { ...existing.response, resultKind: 'replayed' } };
    }

    const draft = this.repo.getDraft(req.draftId);
    if (typeof draft === 'undefined') {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: `draft '${req.draftId}' not found` };
    }

    if (typeof req.expectedVersion === 'number' && req.expectedVersion !== draft.version) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: `draft '${req.draftId}' version conflict: expected ${req.expectedVersion} but current version is ${draft.version}`,
      };
    }

    const revisedAt = this.now().toISOString();
    const nextVersion = draft.version + 1;

    const nextDraft: DraftRecord = {
      id: draft.id,
      version: nextVersion,
      payload: cloneJson(req.payload),
      updatedAt: revisedAt,
    };
    if (typeof req.note !== 'undefined') {
      nextDraft.note = req.note;
    }
    this.repo.saveDraft(nextDraft);

    const response: ReviseDraftResponse = {
      receiptId: this.newId(),
      idempotencyKey: req.idempotencyKey,
      resultKind: 'revised',
      draftId: draft.id,
      version: nextVersion,
      revisedAt,
    };

    this.repo.saveIdempotency({
      idempotencyKey: req.idempotencyKey,
      requestFingerprint: fingerprint,
      response,
    });

    return { ok: true, data: response };
  }
}

export interface ReviseDraftHandler {
  (req: unknown): HandlerResult;
}

export function createReviseDraftHandler(
  repo: ReportRepo = new InMemoryReportRepo(),
  now: () => Date = () => new Date(),
): ReviseDraftHandler {
  const service = new ReviseDraftService({ repo, now });
  return (req: unknown): HandlerResult => {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return validated;
    }
    return service.revise(validated.value);
  };
}

export const handler: ReviseDraftHandler = createReviseDraftHandler();
export default handler;
