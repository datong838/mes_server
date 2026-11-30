import { randomUUID } from 'node:crypto';

/**
 * engineering.routeParameterProfile.reviseDraft
 *
 * 修订（revise）一份已存在的路由参数配置草稿。
 * 分层：handler（校验 + 编排） / service（业务规则） / repo（内存存储）。
 * 错误码：
 *  - INVALID_ARGUMENT  入参非法
 *  - NOT_FOUND         草稿不存在
 *  - VERSION_CONFLICT  版本冲突（乐观锁）
 *  - IDEMPOTENT_REPLAY 幂等重放（同 idempotencyKey 已处理，返回原回执）
 */

export type ResultKind = 'revised' | 'replayed';

export interface ReviseDraftRequest {
  draftId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    name?: string;
    description?: string;
    parameters?: Array<{ key: string; value: string }>;
  };
  operator?: string;
}

export interface ReviseDraftResponse {
  ok: true;
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  updatedAt: string;
}

export interface HandlerError {
  ok: false;
  error: {
    code: 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'VERSION_CONFLICT' | 'IDEMPOTENT_REPLAY' | 'INTERNAL';
    message: string;
  };
}

export type HandlerResult = ReviseDraftResponse | HandlerError;

export interface DraftRecord {
  draftId: string;
  version: number;
  name: string;
  description: string;
  parameters: Array<{ key: string; value: string }>;
  updatedAt: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  version: number;
  resultKind: ResultKind;
  updatedAt: string;
}

export interface ReviseDraftDeps {
  repo: ReviseDraftRepo;
  newId?: () => string;
  now?: () => string;
}

export interface ReviseDraftRepo {
  findDraft(draftId: string): DraftRecord | undefined;
  saveDraft(record: DraftRecord): void;
  findReceipt(idempotencyKey: string): ReceiptRecord | undefined;
  saveReceipt(record: ReceiptRecord): void;
}

/** 泛型化的类型守卫：入参必须泛型，避免收窄失败。 */
export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function invalid(message: string): HandlerError {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message } };
}

function validate(input: unknown): HandlerResult | ReviseDraftRequest {
  if (!isPlainObject(input)) {
    return invalid('request body must be an object');
  }
  const draftId = input['draftId'];
  const idempotencyKey = input['idempotencyKey'];
  const expectedVersion = input['expectedVersion'];
  const patch = input['patch'];
  const operator = input['operator'];

  if (!isNonEmptyString(draftId)) {
    return invalid('draftId is required');
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return invalid('idempotencyKey is required');
  }
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    return invalid('expectedVersion must be a positive integer');
  }
  if (!isPlainObject(patch)) {
    return invalid('patch must be an object');
  }

  const name = patch['name'];
  const description = patch['description'];
  const parameters = patch['parameters'];

  if (name !== undefined && !isNonEmptyString(name)) {
    return invalid('patch.name must be a non-empty string when provided');
  }
  if (description !== undefined && typeof description !== 'string') {
    return invalid('patch.description must be a string when provided');
  }
  if (parameters !== undefined) {
    if (!Array.isArray(parameters)) {
      return invalid('patch.parameters must be an array when provided');
    }
    for (const item of parameters) {
      if (!isPlainObject(item)) {
        return invalid('patch.parameters items must be objects');
      }
      if (!isNonEmptyString(item['key'])) {
        return invalid('patch.parameters[].key is required');
      }
      if (typeof item['value'] !== 'string') {
        return invalid('patch.parameters[].value must be a string');
      }
    }
  }
  if (operator !== undefined && typeof operator !== 'string') {
    return invalid('operator must be a string when provided');
  }

  const normalizedPatch: ReviseDraftRequest['patch'] = {};
  if (name !== undefined) {
    normalizedPatch.name = name;
  }
  if (description !== undefined) {
    normalizedPatch.description = description;
  }
  if (parameters !== undefined) {
    normalizedPatch.parameters = parameters.map((item) => ({
      key: item['key'] as string,
      value: item['value'] as string,
    }));
  }

  return {
    draftId,
    idempotencyKey,
    expectedVersion,
    patch: normalizedPatch,
    ...(operator !== undefined ? { operator } : {}),
  };
}

function applyPatch(draft: DraftRecord, patch: ReviseDraftRequest['patch']): DraftRecord {
  return {
    draftId: draft.draftId,
    version: draft.version + 1,
    name: patch.name ?? draft.name,
    description: patch.description ?? draft.description,
    parameters: patch.parameters ?? draft.parameters,
    updatedAt: draft.updatedAt,
  };
}

export function createReviseDraftHandler(deps: ReviseDraftDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date().toISOString());

  return function handler(req: unknown): HandlerResult {
    const validated = validate(req);
    if ((validated as { ok?: unknown }).ok === false) {
      return validated as HandlerError;
    }
    const input = validated as ReviseDraftRequest;

    // 幂等：同 idempotencyKey 直接回放原回执
    const existingReceipt = deps.repo.findReceipt(input.idempotencyKey);
    if (existingReceipt !== undefined) {
      return {
        ok: true,
        receiptId: existingReceipt.receiptId,
        idempotencyKey: existingReceipt.idempotencyKey,
        resultKind: 'replayed',
        draftId: existingReceipt.draftId,
        version: existingReceipt.version,
        updatedAt: existingReceipt.updatedAt,
      };
    }

    const draft = deps.repo.findDraft(input.draftId);
    if (draft === undefined) {
      return { ok: false, error: { code: 'NOT_FOUND', message: `draft ${input.draftId} not found` } };
    }
    if (draft.version !== input.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `expected version ${input.expectedVersion} but current is ${draft.version}`,
        },
      };
    }

    const timestamp = now();
    const patched = applyPatch(draft, input.patch);
    const nextDraft: DraftRecord = { ...patched, updatedAt: timestamp };
    deps.repo.saveDraft(nextDraft);

    const receipt: ReceiptRecord = {
      receiptId: newId(),
      idempotencyKey: input.idempotencyKey,
      draftId: nextDraft.draftId,
      version: nextDraft.version,
      resultKind: 'revised',
      updatedAt: timestamp,
    };
    deps.repo.saveReceipt(receipt);

    return {
      ok: true,
      receiptId: receipt.receiptId,
      idempotencyKey: receipt.idempotencyKey,
      resultKind: 'revised',
      draftId: nextDraft.draftId,
      version: nextDraft.version,
      updatedAt: nextDraft.updatedAt,
    };
  };
}

export function createInMemoryReviseDraftRepo(seed: DraftRecord[] = []): ReviseDraftRepo {
  const drafts = new Map<string, DraftRecord>();
  for (const d of seed) {
    drafts.set(d.draftId, d);
  }
  const receipts = new Map<string, ReceiptRecord>();
  return {
    findDraft(draftId: string): DraftRecord | undefined {
      return drafts.get(draftId);
    },
    saveDraft(record: DraftRecord): void {
      drafts.set(record.draftId, record);
    },
    findReceipt(idempotencyKey: string): ReceiptRecord | undefined {
      return receipts.get(idempotencyKey);
    },
    saveReceipt(record: ReceiptRecord): void {
      receipts.set(record.idempotencyKey, record);
    },
  };
}

export const handler = createReviseDraftHandler({
  repo: createInMemoryReviseDraftRepo(),
});
