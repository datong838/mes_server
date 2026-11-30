import { randomUUID } from 'node:crypto';

/** 时钟抽象：返回毫秒时间戳 */
export type Clock = () => number;

/** 幂等键/ID 生成器 */
export type IdGenerator = () => string;

/** 统一错误码 */
export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENCY_MISMATCH'
  | 'INTERNAL';

/** 结果种类 */
export type ResultKind = 'created' | 'updated' | 'unchanged';

/** 业务错误 */
export class HandlerError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'HandlerError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/** 成功回执 */
export interface HandlerSuccess<T> {
  ok: true;
  data: T;
}

/** 失败回执 */
export interface HandlerFailure {
  ok: false;
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

/** handler 统一返回 */
export type HandlerResult<T> = HandlerSuccess<T> | HandlerFailure;

/** 质量计划记录 */
export interface PlanRecord {
  id: string;
  planNo: string;
  title: string;
  status: 'draft' | 'revised' | 'published';
  revision: number;
  items: PlanItem[];
  remark?: string;
  updatedAt: number;
  createdAt: number;
}

export interface PlanItem {
  code: string;
  name: string;
  checkPoint: string;
  standard: string;
}

/** 回执记录（幂等） */
export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  apiId: string;
  resultKind: ResultKind;
  payloadHash: string;
  response: ReviseDraftResponse;
  createdAt: number;
}

/** 计划仓储 */
export interface PlanRepo {
  getById(id: string): Promise<PlanRecord | undefined>;
  save(record: PlanRecord): Promise<PlanRecord>;
}

/** 回执仓储 */
export interface ReceiptRepo {
  getByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined>;
  save(record: ReceiptRecord): Promise<ReceiptRecord>;
}

/** 修订请求 */
export interface ReviseDraftRequest {
  planId: string;
  idempotencyKey: string;
  expectedRevision: number;
  title?: string;
  items?: PlanItem[];
  remark?: string;
}

/** 修订响应 */
export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  planId: string;
  planNo: string;
  revision: number;
  status: PlanRecord['status'];
  updatedAt: number;
}

/** handler 依赖注入 */
export interface HandlerDeps {
  planRepo: PlanRepo;
  receiptRepo: ReceiptRepo;
  clock: Clock;
  newId: IdGenerator;
}

/** 固定时钟工厂 */
export function createFixedClock(fixed: number): Clock {
  return () => fixed;
}

/** 顺序 ID 生成器工厂 */
export function createSequentialIdGenerator(prefix: string, start = 1): IdGenerator {
  let seq = start;
  return () => {
    const current = seq;
    seq += 1;
    return `${prefix}-${current}`;
  };
}

/** 内存计划仓储 */
export function createInMemoryPlanRepo(seed: PlanRecord[] = []): PlanRepo {
  const store = new Map<string, PlanRecord>();
  for (const record of seed) {
    store.set(record.id, { ...record, items: record.items.map((it) => ({ ...it })) });
  }
  return {
    async getById(id: string): Promise<PlanRecord | undefined> {
      const found = store.get(id);
      if (found === undefined) {
        return undefined;
      }
      return { ...found, items: found.items.map((it) => ({ ...it })) };
    },
    async save(record: PlanRecord): Promise<PlanRecord> {
      const cloned: PlanRecord = { ...record, items: record.items.map((it) => ({ ...it })) };
      store.set(cloned.id, cloned);
      return { ...cloned, items: cloned.items.map((it) => ({ ...it })) };
    },
  };
}

/** 内存回执仓储 */
export function createInMemoryReceiptRepo(): ReceiptRepo {
  const store = new Map<string, ReceiptRecord>();
  return {
    async getByIdempotencyKey(key: string): Promise<ReceiptRecord | undefined> {
      const found = store.get(key);
      if (found === undefined) {
        return undefined;
      }
      return { ...found, response: { ...found.response } };
    },
    async save(record: ReceiptRecord): Promise<ReceiptRecord> {
      const cloned: ReceiptRecord = { ...record, response: { ...record.response } };
      store.set(cloned.idempotencyKey, cloned);
      return { ...cloned, response: { ...cloned.response } };
    },
  };
}

const API_ID = 'quality.plan.reviseDraft';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts = keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`);
  return `{${parts.join(',')}}`;
}

function hashPayload(payload: unknown): string {
  const text = stableStringify(payload);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function parsePlanItem(raw: unknown, index: number): PlanItem {
  if (!isPlainObject(raw)) {
    throw new HandlerError('INVALID_ARGUMENT', `items[${index}] 必须是对象`);
  }
  const code = raw['code'];
  const name = raw['name'];
  const checkPoint = raw['checkPoint'];
  const standard = raw['standard'];
  if (!isNonEmptyString(code)) {
    throw new HandlerError('INVALID_ARGUMENT', `items[${index}].code 必须是非空字符串`);
  }
  if (!isNonEmptyString(name)) {
    throw new HandlerError('INVALID_ARGUMENT', `items[${index}].name 必须是非空字符串`);
  }
  if (!isNonEmptyString(checkPoint)) {
    throw new HandlerError('INVALID_ARGUMENT', `items[${index}].checkPoint 必须是非空字符串`);
  }
  if (!isNonEmptyString(standard)) {
    throw new HandlerError('INVALID_ARGUMENT', `items[${index}].standard 必须是非空字符串`);
  }
  return { code, name, checkPoint, standard };
}

function validateRequest(input: unknown): ReviseDraftRequest {
  if (!isPlainObject(input)) {
    throw new HandlerError('INVALID_ARGUMENT', '请求体必须是对象');
  }
  const planId = input['planId'];
  const idempotencyKey = input['idempotencyKey'];
  const expectedRevision = input['expectedRevision'];

  if (!isNonEmptyString(planId)) {
    throw new HandlerError('INVALID_ARGUMENT', 'planId 必须是非空字符串');
  }
  if (!isNonEmptyString(idempotencyKey)) {
    throw new HandlerError('INVALID_ARGUMENT', 'idempotencyKey 必须是非空字符串');
  }
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw new HandlerError('INVALID_ARGUMENT', 'expectedRevision 必须是非负整数');
  }

  const result: ReviseDraftRequest = { planId, idempotencyKey, expectedRevision };

  const title = input['title'];
  if (title !== undefined) {
    if (!isNonEmptyString(title)) {
      throw new HandlerError('INVALID_ARGUMENT', 'title 必须是非空字符串');
    }
    result.title = title;
  }

  const remark = input['remark'];
  if (remark !== undefined) {
    if (typeof remark !== 'string') {
      throw new HandlerError('INVALID_ARGUMENT', 'remark 必须是字符串');
    }
    result.remark = remark;
  }

  const items = input['items'];
  if (items !== undefined) {
    if (!Array.isArray(items)) {
      throw new HandlerError('INVALID_ARGUMENT', 'items 必须是数组');
    }
    if (items.length === 0) {
      throw new HandlerError('INVALID_ARGUMENT', 'items 不能为空数组');
    }
    result.items = items.map((raw, index) => parsePlanItem(raw, index));
  }

  if (result.title === undefined && result.items === undefined && result.remark === undefined) {
    throw new HandlerError('INVALID_ARGUMENT', '至少需要提供 title/items/remark 之一进行修订');
  }

  return result;
}

function toFailure(error: unknown): HandlerFailure {
  if (error instanceof HandlerError) {
    const failure: HandlerFailure = {
      ok: false,
      error: { code: error.code, message: error.message },
    };
    if (error.details !== undefined) {
      failure.error.details = error.details;
    }
    return failure;
  }
  const message = error instanceof Error ? error.message : '未知错误';
  return { ok: false, error: { code: 'INTERNAL', message } };
}

/** 创建修订草稿 handler */
export function createReviseDraftHandler(
  deps: HandlerDeps,
): (req: unknown) => Promise<HandlerResult<ReviseDraftResponse>> {
  const newId: IdGenerator = deps.newId ?? randomUUID;

  return async function reviseDraftHandler(req: unknown): Promise<HandlerResult<ReviseDraftResponse>> {
    try {
      const request = validateRequest(req);
      const payloadHash = hashPayload({
        planId: request.planId,
        expectedRevision: request.expectedRevision,
        title: request.title ?? null,
        items: request.items ?? null,
        remark: request.remark ?? null,
      });

      const existingReceipt = await deps.receiptRepo.getByIdempotencyKey(request.idempotencyKey);
      if (existingReceipt !== undefined) {
        if (existingReceipt.payloadHash !== payloadHash) {
          throw new HandlerError(
            'IDEMPOTENCY_MISMATCH',
            '相同 idempotencyKey 提交了不同内容',
            { idempotencyKey: request.idempotencyKey },
          );
        }
        return { ok: true, data: { ...existingReceipt.response } };
      }

      const plan = await deps.planRepo.getById(request.planId);
      if (plan === undefined) {
        throw new HandlerError('NOT_FOUND', `计划不存在: ${request.planId}`, { planId: request.planId });
      }
      if (plan.revision !== request.expectedRevision) {
        throw new HandlerError(
          'CONFLICT',
          `版本冲突: 期望 ${request.expectedRevision}，实际 ${plan.revision}`,
          { expectedRevision: request.expectedRevision, actualRevision: plan.revision },
        );
      }

      const now = deps.clock();
      const nextRevision = plan.revision + 1;
      const updated: PlanRecord = {
        ...plan,
        title: request.title ?? plan.title,
        items: request.items !== undefined ? request.items.map((it) => ({ ...it })) : plan.items.map((it) => ({ ...it })),
        status: 'revised',
        revision: nextRevision,
        updatedAt: now,
      };
      if (request.remark !== undefined) {
        updated.remark = request.remark;
      }

      const saved = await deps.planRepo.save(updated);

      const response: ReviseDraftResponse = {
        receiptId: newId(),
        idempotencyKey: request.idempotencyKey,
        resultKind: 'updated',
        planId: saved.id,
        planNo: saved.planNo,
        revision: saved.revision,
        status: saved.status,
        updatedAt: saved.updatedAt,
      };

      const receipt: ReceiptRecord = {
        receiptId: response.receiptId,
        idempotencyKey: request.idempotencyKey,
        apiId: API_ID,
        resultKind: response.resultKind,
        payloadHash,
        response: { ...response },
        createdAt: now,
      };
      await deps.receiptRepo.save(receipt);

      return { ok: true, data: response };
    } catch (error) {
      return toFailure(error);
    }
  };
}
