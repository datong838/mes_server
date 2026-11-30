import { randomUUID } from 'node:crypto';

/**
 * dictionary.engineeringParameter.reviseDraft
 *
 * 修订工程参数字典草稿：对已存在的草稿做字段级修订，写入新版本号，
 * 并保证幂等（同一 idempotencyKey 重复提交返回首次回执）。
 */

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  /** 草稿标识 */
  draftId: string;
  /** 幂等键，客户端生成 */
  idempotencyKey: string;
  /** 期望修订的版本号（乐观锁） */
  expectedRevision: number;
  /** 修订后的字段集合，至少一项 */
  patch: {
    name?: string;
    code?: string;
    unit?: string;
    dataType?: 'number' | 'string' | 'boolean';
    description?: string;
  };
  /** 操作人 */
  operatorId: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  revision: number;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'EMPTY_PATCH'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  draftId: string;
  revision: number;
  name: string;
  code: string;
  unit: string;
  dataType: 'number' | 'string' | 'boolean';
  description: string;
  updatedAt: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  revision: number;
  resultKind: ResultKind;
  updatedAt: string;
}

export interface ReviseDraftRepo {
  findDraft(draftId: string): Promise<DraftRecord | null>;
  saveDraft(record: DraftRecord): Promise<void>;
  findReceipt(idempotencyKey: string): Promise<ReceiptRecord | null>;
  saveReceipt(record: ReceiptRecord): Promise<void>;
}

export interface HandlerDeps {
  repo: ReviseDraftRepo;
  newId?: () => string;
  now?: () => Date;
}

const DATA_TYPES: ReadonlyArray<DraftRecord['dataType']> = ['number', 'string', 'boolean'];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isDataType(v: unknown): v is DraftRecord['dataType'] {
  return typeof v === 'string' && (DATA_TYPES as ReadonlyArray<string>).includes(v);
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

interface NormalizedPatch {
  name?: string;
  code?: string;
  unit?: string;
  dataType?: DraftRecord['dataType'];
  description?: string;
}

function normalizePatch(raw: unknown): HandlerResult<NormalizedPatch> {
  if (!isPlainObject(raw)) {
    return invalid('patch 必须是对象');
  }
  const patch: NormalizedPatch = {};
  let count = 0;

  if (raw.name !== undefined) {
    if (!isNonEmptyString(raw.name)) return invalid('patch.name 必须是非空字符串');
    patch.name = raw.name.trim();
    count += 1;
  }
  if (raw.code !== undefined) {
    if (!isNonEmptyString(raw.code)) return invalid('patch.code 必须是非空字符串');
    patch.code = raw.code.trim();
    count += 1;
  }
  if (raw.unit !== undefined) {
    if (!isNonEmptyString(raw.unit)) return invalid('patch.unit 必须是非空字符串');
    patch.unit = raw.unit.trim();
    count += 1;
  }
  if (raw.dataType !== undefined) {
    if (!isDataType(raw.dataType)) {
      return invalid('patch.dataType 必须是 number|string|boolean 之一');
    }
    patch.dataType = raw.dataType;
    count += 1;
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string') return invalid('patch.description 必须是字符串');
    patch.description = raw.description;
    count += 1;
  }

  if (count === 0) {
    return { ok: false, error: { code: 'EMPTY_PATCH', message: 'patch 至少包含一个可修订字段' } };
  }
  return { ok: true, data: patch };
}

function validateRequest(raw: unknown): HandlerResult<ReviseDraftRequest> {
  if (!isPlainObject(raw)) {
    return invalid('请求体必须是对象');
  }
  if (!isNonEmptyString(raw.draftId)) {
    return invalid('draftId 必须是非空字符串');
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return invalid('idempotencyKey 必须是非空字符串');
  }
  if (typeof raw.expectedRevision !== 'number' || !Number.isInteger(raw.expectedRevision) || raw.expectedRevision < 0) {
    return invalid('expectedRevision 必须是非负整数');
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return invalid('operatorId 必须是非空字符串');
  }
  const patchResult = normalizePatch(raw.patch);
  if (!patchResult.ok) {
    return patchResult;
  }
  return {
    ok: true,
    data: {
      draftId: raw.draftId.trim(),
      idempotencyKey: raw.idempotencyKey.trim(),
      expectedRevision: raw.expectedRevision,
      operatorId: raw.operatorId.trim(),
      patch: patchResult.data,
    },
  };
}

function applyPatch(base: DraftRecord, patch: NormalizedPatch): DraftRecord {
  return {
    ...base,
    name: patch.name ?? base.name,
    code: patch.code ?? base.code,
    unit: patch.unit ?? base.unit,
    dataType: patch.dataType ?? base.dataType,
    description: patch.description ?? base.description,
  };
}

function isSameContent(a: DraftRecord, b: DraftRecord): boolean {
  return (
    a.name === b.name &&
    a.code === b.code &&
    a.unit === b.unit &&
    a.dataType === b.dataType &&
    a.description === b.description
  );
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const newId: () => string = deps.newId ?? randomUUID;
  const now: () => Date = deps.now ?? (() => new Date());

  return async function handler(raw: unknown): Promise<HandlerResult<ReviseDraftResponse>> {
    const validated = validateRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.data;

    try {
      const existingReceipt = await deps.repo.findReceipt(req.idempotencyKey);
      if (existingReceipt !== null) {
        return {
          ok: true,
          data: {
            receiptId: existingReceipt.receiptId,
            idempotencyKey: existingReceipt.idempotencyKey,
            resultKind: existingReceipt.resultKind,
            draftId: existingReceipt.draftId,
            revision: existingReceipt.revision,
            updatedAt: existingReceipt.updatedAt,
          },
        };
      }

      const draft = await deps.repo.findDraft(req.draftId);
      if (draft === null) {
        return {
          ok: false,
          error: { code: 'DRAFT_NOT_FOUND', message: `草稿不存在: ${req.draftId}`, details: { draftId: req.draftId } },
        };
      }

      if (draft.revision !== req.expectedRevision) {
        return {
          ok: false,
          error: {
            code: 'REVISION_CONFLICT',
            message: '草稿版本已变更，请刷新后重试',
            details: { expectedRevision: req.expectedRevision, actualRevision: draft.revision },
          },
        };
      }

      const patched = applyPatch(draft, req.patch);
      const updatedAt = now().toISOString();
      const unchanged = isSameContent(draft, patched);
      const nextRevision = unchanged ? draft.revision : draft.revision + 1;

      const saved: DraftRecord = { ...patched, revision: nextRevision, updatedAt };
      await deps.repo.saveDraft(saved);

      const receipt: ReceiptRecord = {
        receiptId: newId(),
        idempotencyKey: req.idempotencyKey,
        draftId: saved.draftId,
        revision: saved.revision,
        resultKind: unchanged ? 'unchanged' : 'revised',
        updatedAt,
      };
      await deps.repo.saveReceipt(receipt);

      return {
        ok: true,
        data: {
          receiptId: receipt.receiptId,
          idempotencyKey: receipt.idempotencyKey,
          resultKind: receipt.resultKind,
          draftId: receipt.draftId,
          revision: receipt.revision,
          updatedAt: receipt.updatedAt,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : '未知错误';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export interface InMemoryReviseDraftRepo extends ReviseDraftRepo {
  seedDraft(record: DraftRecord): void;
  getDraft(draftId: string): DraftRecord | undefined;
}

export function createInMemoryRepo(): InMemoryReviseDraftRepo {
  const drafts = new Map<string, DraftRecord>();
  const receipts = new Map<string, ReceiptRecord>();
  return {
    async findDraft(draftId: string): Promise<DraftRecord | null> {
      return drafts.get(draftId) ?? null;
    },
    async saveDraft(record: DraftRecord): Promise<void> {
      drafts.set(record.draftId, record);
    },
    async findReceipt(idempotencyKey: string): Promise<ReceiptRecord | null> {
      return receipts.get(idempotencyKey) ?? null;
    },
    async saveReceipt(record: ReceiptRecord): Promise<void> {
      receipts.set(record.idempotencyKey, record);
    },
    seedDraft(record: DraftRecord): void {
      drafts.set(record.draftId, record);
    },
    getDraft(draftId: string): DraftRecord | undefined {
      return drafts.get(draftId);
    },
  };
}
