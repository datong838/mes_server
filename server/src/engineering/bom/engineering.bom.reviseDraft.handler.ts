import { randomUUID } from 'node:crypto';

/**
 * engineering.bom.reviseDraft
 *
 * 修订 BOM 草稿：对已存在的 BOM 草稿（由 engineering.bom.createDraft 创建）
 * 应用一组行级变更（新增/更新/删除），并返回新的草稿版本回执。
 *
 * 分层：handler（校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 三层合并在本文件内，但职责边界清晰，错误码明确。
 *
 * 既有公共导出全部保留（BomDraftRecord / ErrorCode / ResultKind /
 * createInMemoryDeps / reviseDraft / validateRequest 等），仅做新增。
 */

// ---------------------------------------------------------------------------
// 公共类型与错误码
// ---------------------------------------------------------------------------

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'VERSION_MISMATCH'
  | 'INTERNAL';

export type ResultKind = 'revised' | 'unchanged';

export interface BomLineRecord {
  lineId: string;
  materialCode: string;
  quantity: number;
  unit: string;
}

export interface BomDraftRecord {
  draftId: string;
  bomCode: string;
  version: number;
  status: 'draft' | 'released';
  lines: BomLineRecord[];
  updatedAt: string;
}

export interface BomLineChange {
  op: 'add' | 'update' | 'remove';
  lineId?: string;
  materialCode?: string;
  quantity?: number;
  unit?: string;
}

export interface ReviseDraftRequest {
  draftId: string;
  expectedVersion: number;
  changes: BomLineChange[];
  idempotencyKey?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  version: number;
  lines: BomLineRecord[];
  updatedAt: string;
}

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

// ---------------------------------------------------------------------------
// 依赖注入契约
// ---------------------------------------------------------------------------

export type Clock = () => string;
export type IdGenerator = () => string;

export interface IdempotencyRecord {
  key: string;
  response: ReviseDraftResponse;
}

export interface IdempotencyRepo {
  get(key: string): Promise<IdempotencyRecord | undefined>;
  put(record: IdempotencyRecord): Promise<void>;
}

export interface BomDraftRepo {
  findById(draftId: string): Promise<BomDraftRecord | undefined>;
  save(record: BomDraftRecord): Promise<void>;
}

export interface ReviseDraftDeps {
  draftRepo: BomDraftRepo;
  idempotencyRepo: IdempotencyRepo;
  clock?: Clock;
  newId?: IdGenerator;
}

// ---------------------------------------------------------------------------
// 输入校验（handler 层）
// ---------------------------------------------------------------------------

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validateChange(change: BomLineChange, index: number): HandlerError | undefined {
  if (change == null || typeof change !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: `changes[${index}] 必须是对象` };
  }
  if (change.op !== 'add' && change.op !== 'update' && change.op !== 'remove') {
    return { code: 'INVALID_ARGUMENT', message: `changes[${index}].op 非法` };
  }
  if (change.op === 'add') {
    if (!isNonEmptyString(change.materialCode)) {
      return { code: 'INVALID_ARGUMENT', message: `changes[${index}].materialCode 必填` };
    }
    if (!isFiniteNumber(change.quantity) || change.quantity <= 0) {
      return { code: 'INVALID_ARGUMENT', message: `changes[${index}].quantity 必须为正数` };
    }
    if (!isNonEmptyString(change.unit)) {
      return { code: 'INVALID_ARGUMENT', message: `changes[${index}].unit 必填` };
    }
  }
  if (change.op === 'update') {
    if (!isNonEmptyString(change.lineId)) {
      return { code: 'INVALID_ARGUMENT', message: `changes[${index}].lineId 必填` };
    }
    if (change.quantity !== undefined && (!isFiniteNumber(change.quantity) || change.quantity <= 0)) {
      return { code: 'INVALID_ARGUMENT', message: `changes[${index}].quantity 必须为正数` };
    }
  }
  if (change.op === 'remove') {
    if (!isNonEmptyString(change.lineId)) {
      return { code: 'INVALID_ARGUMENT', message: `changes[${index}].lineId 必填` };
    }
  }
  return undefined;
}

export function validateRequest(req: ReviseDraftRequest): HandlerError | undefined {
  if (req == null || typeof req !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: '请求体必须是对象' };
  }
  if (!isNonEmptyString(req.draftId)) {
    return { code: 'INVALID_ARGUMENT', message: 'draftId 必填' };
  }
  if (!isFiniteNumber(req.expectedVersion) || req.expectedVersion < 1) {
    return { code: 'INVALID_ARGUMENT', message: 'expectedVersion 必须为正整数' };
  }
  if (!Array.isArray(req.changes) || req.changes.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'changes 必须为非空数组' };
  }
  for (let i = 0; i < req.changes.length; i += 1) {
    const err = validateChange(req.changes[i], i);
    if (err) return err;
  }
  if (req.idempotencyKey !== undefined && !isNonEmptyString(req.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey 不能为空字符串' };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// service 层：业务规则
// ---------------------------------------------------------------------------

function applyChanges(
  draft: BomDraftRecord,
  changes: BomLineChange[],
  newId: IdGenerator,
): HandlerResult<BomLineRecord[]> {
  const lines: BomLineRecord[] = draft.lines.map((l) => ({ ...l }));
  for (const change of changes) {
    if (change.op === 'add') {
      lines.push({
        lineId: newId(),
        materialCode: change.materialCode as string,
        quantity: change.quantity as number,
        unit: change.unit as string,
      });
      continue;
    }
    if (change.op === 'update') {
      const target = lines.find((l) => l.lineId === change.lineId);
      if (!target) {
        return {
          ok: false,
          error: { code: 'NOT_FOUND', message: `行不存在: ${String(change.lineId)}` },
        };
      }
      if (change.quantity !== undefined) target.quantity = change.quantity;
      if (change.unit !== undefined) target.unit = change.unit;
      if (change.materialCode !== undefined) target.materialCode = change.materialCode;
      continue;
    }
    const idx = lines.findIndex((l) => l.lineId === change.lineId);
    if (idx < 0) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: `行不存在: ${String(change.lineId)}` },
      };
    }
    lines.splice(idx, 1);
  }
  return { ok: true, value: lines };
}

// ---------------------------------------------------------------------------
// 核心用例：reviseDraft
// ---------------------------------------------------------------------------

export async function reviseDraft(
  req: ReviseDraftRequest,
  deps: ReviseDraftDeps,
): Promise<HandlerResult<ReviseDraftResponse>> {
  const validationError = validateRequest(req);
  if (validationError) {
    return { ok: false, error: validationError };
  }

  const clock: Clock = deps.clock ?? (() => new Date().toISOString());
  const newId: IdGenerator = deps.newId ?? randomUUID;
  const idempotencyKey = req.idempotencyKey ?? newId();

  const existing = await deps.idempotencyRepo.get(idempotencyKey);
  if (existing) {
    return { ok: true, value: existing.response };
  }

  const draft = await deps.draftRepo.findById(req.draftId);
  if (!draft) {
    return { ok: false, error: { code: 'NOT_FOUND', message: `草稿不存在: ${req.draftId}` } };
  }
  if (draft.status !== 'draft') {
    return { ok: false, error: { code: 'CONFLICT', message: '仅草稿状态可修订' } };
  }
  if (draft.version !== req.expectedVersion) {
    return {
      ok: false,
      error: {
        code: 'VERSION_MISMATCH',
        message: '版本不一致',
        details: { expected: req.expectedVersion, actual: draft.version },
      },
    };
  }

  const applied = applyChanges(draft, req.changes, newId);
  if (!applied.ok) {
    return applied;
  }

  const updatedAt = clock();
  const nextDraft: BomDraftRecord = {
    ...draft,
    version: draft.version + 1,
    lines: applied.value,
    updatedAt,
  };
  await deps.draftRepo.save(nextDraft);

  const response: ReviseDraftResponse = {
    receiptId: newId(),
    idempotencyKey,
    resultKind: 'revised',
    draftId: nextDraft.draftId,
    version: nextDraft.version,
    lines: nextDraft.lines,
    updatedAt: nextDraft.updatedAt,
  };

  await deps.idempotencyRepo.put({ key: idempotencyKey, response });
  return { ok: true, value: response };
}

// ---------------------------------------------------------------------------
// handler 层：入参校验 + 编排
// ---------------------------------------------------------------------------

export async function handler(
  req: ReviseDraftRequest,
  deps: ReviseDraftDeps,
): Promise<HandlerResult<ReviseDraftResponse>> {
  try {
    return await reviseDraft(req, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : '未知错误';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

// ---------------------------------------------------------------------------
// 测试/本地用内存依赖
// ---------------------------------------------------------------------------

export interface InMemoryDeps extends ReviseDraftDeps {
  drafts: Map<string, BomDraftRecord>;
  idempotency: Map<string, IdempotencyRecord>;
}

export function createInMemoryDeps(seed?: BomDraftRecord[]): InMemoryDeps {
  const drafts = new Map<string, BomDraftRecord>();
  for (const d of seed ?? []) {
    drafts.set(d.draftId, { ...d, lines: d.lines.map((l) => ({ ...l })) });
  }
  const idempotency = new Map<string, IdempotencyRecord>();

  const draftRepo: BomDraftRepo = {
    async findById(draftId: string): Promise<BomDraftRecord | undefined> {
      const found = drafts.get(draftId);
      return found ? { ...found, lines: found.lines.map((l) => ({ ...l })) } : undefined;
    },
    async save(record: BomDraftRecord): Promise<void> {
      drafts.set(record.draftId, { ...record, lines: record.lines.map((l) => ({ ...l })) });
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async get(key: string): Promise<IdempotencyRecord | undefined> {
      return idempotency.get(key);
    },
    async put(record: IdempotencyRecord): Promise<void> {
      idempotency.set(record.key, record);
    },
  };

  return {
    draftRepo,
    idempotencyRepo,
    drafts,
    idempotency,
    clock: () => '2024-01-01T00:00:00.000Z',
  };
}
