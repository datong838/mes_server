import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

/**
 * bill.reception.reviseDraft
 *
 * 修订（修改）一张已存在的收货草稿单。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问，内存实现）。
 * 错误码：
 *   INVALID_ARGUMENT   入参非法
 *   NOT_FOUND          草稿不存在
 *   CONFLICT_STATE     草稿状态不允许修订
 *   IDEMPOTENT_REPLAY  幂等重放（相同 idempotencyKey 已成功处理）
 *   IDEMPOTENCY_MISMATCH 相同 idempotencyKey 但请求体不同
 */

export type ResultKind = 'applied' | 'replayed';

export interface ReviseDraftLineInput {
  lineNo: number;
  skuId: string;
  qty: number;
  remark?: string;
}

export interface ReviseDraftRequest {
  receiptId: string;
  idempotencyKey: string;
  expectedVersion: number;
  lines: ReviseDraftLineInput[];
  remark?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  version: number;
  lines: ReviseDraftLineInput[];
  remark?: string;
  updatedAt: string;
}

export interface ErrorResponse {
  ok: false;
  code: string;
  message: string;
}

export type HandlerResult = { ok: true; data: ReviseDraftResponse } | ErrorResponse;

export interface DraftRecord {
  receiptId: string;
  status: 'draft' | 'submitted' | 'cancelled';
  version: number;
  lines: ReviseDraftLineInput[];
  remark?: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestHash: string;
  response: ReviseDraftResponse;
}

/* ------------------------------------------------------------------ */
/* repo 层：内存数据访问                                                */
/* ------------------------------------------------------------------ */

export interface ReceptionRepo {
  findDraft(receiptId: string): DraftRecord | undefined;
  saveDraft(record: DraftRecord): void;
  findIdempotency(key: string): IdempotencyRecord | undefined;
  saveIdempotency(record: IdempotencyRecord): void;
}

export class InMemoryReceptionRepo implements ReceptionRepo {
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

/* ------------------------------------------------------------------ */
/* 工具：稳定序列化 + 哈希（用于幂等请求体比对）                        */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function hashRequest(req: ReviseDraftRequest): string {
  const normalized = {
    receiptId: req.receiptId,
    expectedVersion: req.expectedVersion,
    lines: req.lines.map((l) => ({
      lineNo: l.lineNo,
      skuId: l.skuId,
      qty: l.qty,
      remark: l.remark ?? null,
    })),
    remark: req.remark ?? null,
  };
  return stableStringify(normalized);
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isPositiveNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

export function validateRequest(input: unknown): { ok: true; value: ReviseDraftRequest } | ErrorResponse {
  if (input === null || typeof input !== 'object') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.receiptId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'receiptId is required' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!isNonNegativeInt(raw.expectedVersion)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a non-negative integer' };
  }
  if (!Array.isArray(raw.lines) || raw.lines.length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'lines must be a non-empty array' };
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'remark must be a string' };
  }

  const lines: ReviseDraftLineInput[] = [];
  const seenLineNo = new Set<number>();
  for (let i = 0; i < raw.lines.length; i += 1) {
    const item = raw.lines[i];
    if (item === null || typeof item !== 'object') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}] must be an object` };
    }
    const line = item as Record<string, unknown>;
    if (!isPositiveInt(line.lineNo)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].lineNo must be a positive integer` };
    }
    if (seenLineNo.has(line.lineNo)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].lineNo duplicated: ${line.lineNo}` };
    }
    seenLineNo.add(line.lineNo);
    if (!isNonEmptyString(line.skuId)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].skuId is required` };
    }
    if (!isPositiveNumber(line.qty)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].qty must be a positive number` };
    }
    if (line.remark !== undefined && typeof line.remark !== 'string') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].remark must be a string` };
    }
    const normalized: ReviseDraftLineInput = {
      lineNo: line.lineNo,
      skuId: line.skuId,
      qty: line.qty,
    };
    if (typeof line.remark === 'string') {
      normalized.remark = line.remark;
    }
    lines.push(normalized);
  }

  const value: ReviseDraftRequest = {
    receiptId: raw.receiptId,
    idempotencyKey: raw.idempotencyKey,
    expectedVersion: raw.expectedVersion,
    lines,
  };
  if (typeof raw.remark === 'string') {
    value.remark = raw.remark;
  }
  return { ok: true, value };
}

/* ------------------------------------------------------------------ */
/* service 层：业务规则                                                */
/* ------------------------------------------------------------------ */

export interface Clock {
  now(): string;
}

export const systemClock: Clock = {
  now: () => new Date().toISOString(),
};

export class ReviseDraftService {
  constructor(
    private readonly repo: ReceptionRepo,
    private readonly clock: Clock = systemClock,
  ) {}

  revise(req: ReviseDraftRequest): HandlerResult {
    const requestHash = hashRequest(req);

    // 幂等：先查重放
    const existing = this.repo.findIdempotency(req.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_MISMATCH',
          message: 'idempotencyKey reused with a different request payload',
        };
      }
      return {
        ok: true,
        data: { ...existing.response, resultKind: 'replayed' },
      };
    }

    const draft = this.repo.findDraft(req.receiptId);
    if (!draft) {
      return { ok: false, code: 'NOT_FOUND', message: `draft not found: ${req.receiptId}` };
    }
    if (draft.status !== 'draft') {
      return {
        ok: false,
        code: 'CONFLICT_STATE',
        message: `draft status ${draft.status} does not allow revise`,
      };
    }
    if (draft.version !== req.expectedVersion) {
      return {
        ok: false,
        code: 'CONFLICT_STATE',
        message: `version mismatch: expected ${req.expectedVersion}, actual ${draft.version}`,
      };
    }

    const updatedAt = this.clock.now();
    const nextVersion = draft.version + 1;
    const saved: DraftRecord = {
      receiptId: draft.receiptId,
      status: 'draft',
      version: nextVersion,
      lines: req.lines.map((l) => ({ ...l })),
      updatedAt,
    };
    if (req.remark !== undefined) {
      saved.remark = req.remark;
    }
    this.repo.saveDraft(saved);

    const response: ReviseDraftResponse = {
      receiptId: saved.receiptId,
      idempotencyKey: req.idempotencyKey,
      resultKind: 'applied',
      version: saved.version,
      lines: saved.lines.map((l) => ({ ...l })),
      updatedAt: saved.updatedAt,
    };
    if (saved.remark !== undefined) {
      response.remark = saved.remark;
    }

    this.repo.saveIdempotency({
      idempotencyKey: req.idempotencyKey,
      requestHash,
      response,
    });

    return { ok: true, data: response };
  }
}

/* ------------------------------------------------------------------ */
/* handler 层：入参校验 + 编排                                          */
/* ------------------------------------------------------------------ */

export interface HandlerDeps {
  repo?: ReceptionRepo;
  clock?: Clock;
}

let defaultRepo: ReceptionRepo | undefined;

export function getDefaultRepo(): ReceptionRepo {
  if (!defaultRepo) {
    defaultRepo = new InMemoryReceptionRepo();
  }
  return defaultRepo;
}

export function resetDefaultRepo(): void {
  defaultRepo = undefined;
}

export function handler(input: unknown, deps: HandlerDeps = {}): HandlerResult {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const repo = deps.repo ?? getDefaultRepo();
  const service = new ReviseDraftService(repo, deps.clock ?? systemClock);
  return service.revise(validated.value);
}

export default handler;

/* ------------------------------------------------------------------ */
/* 契约自检辅助：读取 INDEX.json（只读，不修改）                        */
/* ------------------------------------------------------------------ */

export function resolveContractIndexPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '../../../../contracts/schemas/INDEX.json');
}

export function readContractIndex(): Record<string, string> {
  const raw = readFileSync(resolveContractIndexPath(), 'utf8');
  return JSON.parse(raw) as Record<string, string>;
}
