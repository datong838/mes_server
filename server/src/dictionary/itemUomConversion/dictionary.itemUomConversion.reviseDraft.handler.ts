import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  /** 草稿单据标识（createDraft 回执中的 receiptId） */
  receiptId: string;
  /** 幂等键，同一键重复提交返回首次结果 */
  idempotencyKey: string;
  /** 物料编码 */
  itemCode: string;
  /** 计量单位换算明细 */
  conversions: UomConversionLine[];
  /** 操作人 */
  operator: string;
}

export interface UomConversionLine {
  fromUom: string;
  toUom: string;
  /** 换算系数，必须为正数 */
  factor: number;
}

export interface ReviseDraftResponse {
  code: 'OK' | 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'CONFLICT' | 'INTERNAL_ERROR';
  message: string;
  receiptId?: string;
  idempotencyKey?: string;
  resultKind?: ResultKind;
  revision?: number;
}

export interface DraftRecord {
  receiptId: string;
  itemCode: string;
  conversions: UomConversionLine[];
  revision: number;
  status: 'DRAFT';
  updatedBy: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

/** 数据访问层（内存实现，可替换为真实 repo） */
export interface ReviseDraftRepo {
  findDraft(receiptId: string): DraftRecord | undefined;
  saveDraft(record: DraftRecord): void;
  findIdempotency(key: string): IdempotencyRecord | undefined;
  saveIdempotency(record: IdempotencyRecord): void;
}

export class InMemoryReviseDraftRepo implements ReviseDraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  findDraft(receiptId: string): DraftRecord | undefined {
    return this.drafts.get(receiptId);
  }

  saveDraft(record: DraftRecord): void {
    this.drafts.set(record.receiptId, record);
  }

  findIdempotency(key: string): IdempotencyRecord | undefined {
    return this.idempotency.get(key);
  }

  saveIdempotency(record: IdempotencyRecord): void {
    this.idempotency.set(record.idempotencyKey, record);
  }
}

const UOM_PATTERN = /^[A-Za-z0-9_-]{1,16}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(req: unknown): { ok: true; value: ReviseDraftRequest } | { ok: false; message: string } {
  if (typeof req !== 'object' || req === null) {
    return { ok: false, message: 'request must be an object' };
  }
  const r = req as Record<string, unknown>;
  if (!isNonEmptyString(r.receiptId)) {
    return { ok: false, message: 'receiptId is required' };
  }
  if (!isNonEmptyString(r.idempotencyKey)) {
    return { ok: false, message: 'idempotencyKey is required' };
  }
  if (!isNonEmptyString(r.itemCode)) {
    return { ok: false, message: 'itemCode is required' };
  }
  if (!isNonEmptyString(r.operator)) {
    return { ok: false, message: 'operator is required' };
  }
  if (!Array.isArray(r.conversions) || r.conversions.length === 0) {
    return { ok: false, message: 'conversions must be a non-empty array' };
  }
  const conversions: UomConversionLine[] = [];
  for (let i = 0; i < r.conversions.length; i += 1) {
    const raw = r.conversions[i];
    if (typeof raw !== 'object' || raw === null) {
      return { ok: false, message: `conversions[${i}] must be an object` };
    }
    const line = raw as Record<string, unknown>;
    if (typeof line.fromUom !== 'string' || !UOM_PATTERN.test(line.fromUom)) {
      return { ok: false, message: `conversions[${i}].fromUom is invalid` };
    }
    if (typeof line.toUom !== 'string' || !UOM_PATTERN.test(line.toUom)) {
      return { ok: false, message: `conversions[${i}].toUom is invalid` };
    }
    if (line.fromUom === line.toUom) {
      return { ok: false, message: `conversions[${i}] fromUom and toUom must differ` };
    }
    if (typeof line.factor !== 'number' || !Number.isFinite(line.factor) || line.factor <= 0) {
      return { ok: false, message: `conversions[${i}].factor must be a positive number` };
    }
    conversions.push({ fromUom: line.fromUom, toUom: line.toUom, factor: line.factor });
  }
  return {
    ok: true,
    value: {
      receiptId: r.receiptId,
      idempotencyKey: r.idempotencyKey,
      itemCode: r.itemCode,
      operator: r.operator,
      conversions,
    },
  };
}

function fingerprint(req: ReviseDraftRequest): string {
  const lines = req.conversions
    .map((c) => `${c.fromUom}>${c.toUom}:${c.factor}`)
    .sort()
    .join('|');
  return `${req.receiptId}#${req.itemCode}#${lines}`;
}

function sameConversions(a: UomConversionLine[], b: UomConversionLine[]): boolean {
  if (a.length !== b.length) return false;
  const norm = (list: UomConversionLine[]): string =>
    list
      .map((c) => `${c.fromUom}>${c.toUom}:${c.factor}`)
      .sort()
      .join('|');
  return norm(a) === norm(b);
}

export interface ReviseDraftDeps {
  repo: ReviseDraftRepo;
  now?: () => Date;
}

export function createReviseDraftHandler(deps: ReviseDraftDeps) {
  const now = deps.now ?? (() => new Date());
  return function handler(req: unknown): ReviseDraftResponse {
    const validated = validateRequest(req);
    if (!validated.ok) {
      return { code: 'INVALID_ARGUMENT', message: validated.message };
    }
    const input = validated.value;

    const existingIdem = deps.repo.findIdempotency(input.idempotencyKey);
    if (existingIdem) {
      if (existingIdem.requestFingerprint !== fingerprint(input)) {
        return {
          code: 'CONFLICT',
          message: 'idempotencyKey reused with different payload',
          idempotencyKey: input.idempotencyKey,
        };
      }
      return existingIdem.response;
    }

    const draft = deps.repo.findDraft(input.receiptId);
    if (!draft) {
      return {
        code: 'NOT_FOUND',
        message: `draft ${input.receiptId} not found`,
        receiptId: input.receiptId,
        idempotencyKey: input.idempotencyKey,
      };
    }
    if (draft.itemCode !== input.itemCode) {
      return {
        code: 'CONFLICT',
        message: 'itemCode does not match draft',
        receiptId: input.receiptId,
        idempotencyKey: input.idempotencyKey,
      };
    }

    const unchanged = sameConversions(draft.conversions, input.conversions);
    const revision = unchanged ? draft.revision : draft.revision + 1;
    const updated: DraftRecord = {
      receiptId: draft.receiptId,
      itemCode: draft.itemCode,
      conversions: input.conversions.map((c) => ({ ...c })),
      revision,
      status: 'DRAFT',
      updatedBy: input.operator,
      updatedAt: now().toISOString(),
    };
    deps.repo.saveDraft(updated);

    const response: ReviseDraftResponse = {
      code: 'OK',
      message: unchanged ? 'draft unchanged' : 'draft revised',
      receiptId: updated.receiptId,
      idempotencyKey: input.idempotencyKey,
      resultKind: unchanged ? 'unchanged' : 'revised',
      revision: updated.revision,
    };
    deps.repo.saveIdempotency({
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: fingerprint(input),
      response,
    });
    return response;
  };
}

const defaultRepo = new InMemoryReviseDraftRepo();
const defaultHandler = createReviseDraftHandler({ repo: defaultRepo });

export function handler(req: unknown): ReviseDraftResponse {
  return defaultHandler(req);
}

export function seedDraft(record: Omit<DraftRecord, 'status' | 'updatedAt'> & { updatedAt?: string }): void {
  defaultRepo.saveDraft({
    receiptId: record.receiptId,
    itemCode: record.itemCode,
    conversions: record.conversions.map((c) => ({ ...c })),
    revision: record.revision,
    status: 'DRAFT',
    updatedBy: record.updatedBy,
    updatedAt: record.updatedAt ?? new Date().toISOString(),
  });
}

export function newReceiptId(): string {
  return randomUUID();
}
