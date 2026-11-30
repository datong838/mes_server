import { randomUUID } from 'node:crypto';

export type ResultKind = 'draft' | 'revised' | 'rejected';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    lossRatio?: number;
    lossAmount?: number;
    remark?: string;
  };
  operatorId: string;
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
  | 'DRAFT_NOT_EDITABLE'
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
  draftId: string;
  version: number;
  status: 'draft' | 'submitted' | 'archived';
  lossRatio: number;
  lossAmount: number;
  remark: string;
  updatedAt: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface RuleStore {
  getDraft(draftId: string): DraftRecord | undefined;
  saveDraft(draft: DraftRecord): void;
  getReceiptByIdempotencyKey(key: string): ReceiptRecord | undefined;
  saveReceipt(receipt: ReceiptRecord): void;
}

export class InMemoryRuleStore implements RuleStore {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly receipts = new Map<string, ReceiptRecord>();

  getDraft(draftId: string): DraftRecord | undefined {
    const found = this.drafts.get(draftId);
    return found === undefined ? undefined : { ...found };
  }

  saveDraft(draft: DraftRecord): void {
    this.drafts.set(draft.draftId, { ...draft });
  }

  getReceiptByIdempotencyKey(key: string): ReceiptRecord | undefined {
    const found = this.receipts.get(key);
    return found === undefined ? undefined : { ...found, response: { ...found.response } };
  }

  saveReceipt(receipt: ReceiptRecord): void {
    this.receipts.set(receipt.idempotencyKey, {
      ...receipt,
      response: { ...receipt.response },
    });
  }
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

function invalid(message: string): HandlerError {
  return { ok: false, code: 'INVALID_REQUEST', message };
}

export function validateRequest(
  raw: unknown,
): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (!isPlainObject(raw)) {
    return invalid('request body must be an object');
  }

  const draftId = raw['draftId'];
  if (!isNonEmptyString(draftId)) {
    return invalid('draftId must be a non-empty string');
  }

  const idempotencyKey = raw['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey)) {
    return invalid('idempotencyKey must be a non-empty string');
  }

  const expectedVersion = raw['expectedVersion'];
  if (!isFiniteNumber(expectedVersion) || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return invalid('expectedVersion must be a non-negative integer');
  }

  const operatorId = raw['operatorId'];
  if (!isNonEmptyString(operatorId)) {
    return invalid('operatorId must be a non-empty string');
  }

  const patchRaw = raw['patch'];
  if (!isPlainObject(patchRaw)) {
    return invalid('patch must be an object');
  }

  const patch: ReviseDraftRequest['patch'] = {};

  const lossRatio = patchRaw['lossRatio'];
  if (lossRatio !== undefined) {
    if (!isFiniteNumber(lossRatio) || lossRatio < 0 || lossRatio > 1) {
      return invalid('patch.lossRatio must be a number between 0 and 1');
    }
    patch.lossRatio = lossRatio;
  }

  const lossAmount = patchRaw['lossAmount'];
  if (lossAmount !== undefined) {
    if (!isFiniteNumber(lossAmount) || lossAmount < 0) {
      return invalid('patch.lossAmount must be a non-negative number');
    }
    patch.lossAmount = lossAmount;
  }

  const remark = patchRaw['remark'];
  if (remark !== undefined) {
    if (typeof remark !== 'string') {
      return invalid('patch.remark must be a string');
    }
    patch.remark = remark;
  }

  if (
    patch.lossRatio === undefined &&
    patch.lossAmount === undefined &&
    patch.remark === undefined
  ) {
    return invalid('patch must contain at least one field to revise');
  }

  return {
    ok: true,
    value: {
      draftId,
      idempotencyKey,
      expectedVersion,
      patch,
      operatorId,
    },
  };
}

function fingerprintOf(req: ReviseDraftRequest): string {
  const patch = req.patch;
  const parts: string[] = [
    `draftId=${req.draftId}`,
    `expectedVersion=${req.expectedVersion}`,
    `operatorId=${req.operatorId}`,
    `lossRatio=${patch.lossRatio === undefined ? '' : String(patch.lossRatio)}`,
    `lossAmount=${patch.lossAmount === undefined ? '' : String(patch.lossAmount)}`,
    `remark=${patch.remark === undefined ? '' : patch.remark}`,
  ];
  return parts.join('|');
}

export function reviseDraft(req: ReviseDraftRequest, store: RuleStore): HandlerResult {
  const fingerprint = fingerprintOf(req);

  const existingReceipt = store.getReceiptByIdempotencyKey(req.idempotencyKey);
  if (existingReceipt !== undefined) {
    if (existingReceipt.requestFingerprint !== fingerprint) {
      return {
        ok: false,
        code: 'IDEMPOTENCY_CONFLICT',
        message: 'idempotencyKey already used with a different request payload',
      };
    }
    return { ok: true, data: { ...existingReceipt.response } };
  }

  const draft = store.getDraft(req.draftId);
  if (draft === undefined) {
    return {
      ok: false,
      code: 'DRAFT_NOT_FOUND',
      message: `draft ${req.draftId} not found`,
    };
  }

  if (draft.status !== 'draft') {
    return {
      ok: false,
      code: 'DRAFT_NOT_EDITABLE',
      message: `draft ${req.draftId} is in status ${draft.status} and cannot be revised`,
    };
  }

  if (draft.version !== req.expectedVersion) {
    return {
      ok: false,
      code: 'VERSION_CONFLICT',
      message: `expected version ${req.expectedVersion} but current version is ${draft.version}`,
    };
  }

  const revisedAt = new Date().toISOString();
  const nextVersion = draft.version + 1;

  const updated: DraftRecord = {
    draftId: draft.draftId,
    version: nextVersion,
    status: draft.status,
    lossRatio: req.patch.lossRatio === undefined ? draft.lossRatio : req.patch.lossRatio,
    lossAmount: req.patch.lossAmount === undefined ? draft.lossAmount : req.patch.lossAmount,
    remark: req.patch.remark === undefined ? draft.remark : req.patch.remark,
    updatedAt: revisedAt,
  };

  const response: ReviseDraftResponse = {
    receiptId: randomUUID(),
    idempotencyKey: req.idempotencyKey,
    resultKind: 'revised',
    draftId: updated.draftId,
    version: updated.version,
    revisedAt,
  };

  store.saveDraft(updated);
  store.saveReceipt({
    receiptId: response.receiptId,
    idempotencyKey: req.idempotencyKey,
    draftId: updated.draftId,
    requestFingerprint: fingerprint,
    response,
  });

  return { ok: true, data: response };
}

export function handler(raw: unknown, store: RuleStore): HandlerResult {
  const validated = validateRequest(raw);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as HandlerError;
  }
  const req = (validated as { ok: true; value: ReviseDraftRequest }).value;
  return reviseDraft(req, store);
}

export default handler;
