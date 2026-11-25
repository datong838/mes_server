/**
 * M05 mold 域 —— mold.reinstateRetired
 * 将已停用（RETIRED）的模具恢复为可用（ACTIVE）。
 *
 * 分层约定（本文件内实现）：
 *  - handler：入参校验（INVALID_ARGUMENT）+ 幂等键处理 + 编排 + 统一错误码
 *  - service：业务规则（状态机 RETIRED -> ACTIVE、乐观锁版本校验）
 *  - repo：MoldRepo / IdempotencyStore（内存实现，可注入替换）
 */

export type MoldStatus = 'ACTIVE' | 'RETIRED';

export interface MoldRecord {
  moldId: string;
  status: MoldStatus;
  retiredAt: string | null;
  reinstatedAt: string | null;
  version: number;
  updatedAt: string;
}

export interface ReinstateRetiredRequest {
  moldId: string;
  operatorId: string;
  reason: string;
  /** 幂等键：同一 requestId 重放时返回首次结果，不产生新的状态变更 */
  requestId: string;
  /** 乐观锁：期望的当前版本号（可选） */
  expectedVersion?: number;
}

export interface ReinstateRetiredResponse {
  moldId: string;
  status: 'ACTIVE';
  reinstatedAt: string;
  version: number;
  /** true 表示命中幂等重放，本次未产生新的状态变更 */
  replayed: boolean;
}

export type ReinstateRetiredErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MOLD_NOT_FOUND'
  | 'MOLD_NOT_RETIRED'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ReinstateRetiredError {
  code: ReinstateRetiredErrorCode;
  message: string;
  details?: Record<string, string | number | boolean | null>;
}

export type ReinstateRetiredResult =
  | { ok: true; data: ReinstateRetiredResponse }
  | { ok: false; error: ReinstateRetiredError };

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface MoldRepo {
  findById(moldId: string): MoldRecord | null;
  save(record: MoldRecord): void;
}

export function createInMemoryMoldRepo(seed: readonly MoldRecord[] = []): MoldRepo {
  const store = new Map<string, MoldRecord>();
  for (const record of seed) {
    store.set(record.moldId, { ...record });
  }
  return {
    findById(moldId: string): MoldRecord | null {
      const found = store.get(moldId);
      return found === undefined ? null : { ...found };
    },
    save(record: MoldRecord): void {
      store.set(record.moldId, { ...record });
    },
  };
}

export interface IdempotencyEntry {
  fingerprint: string;
  result: { ok: true; data: ReinstateRetiredResponse };
  storedAt: string;
}

export interface IdempotencyStore {
  get(key: string): IdempotencyEntry | null;
  set(key: string, entry: IdempotencyEntry): void;
}

export function createInMemoryIdempotencyStore(): IdempotencyStore {
  const store = new Map<string, IdempotencyEntry>();
  return {
    get(key: string): IdempotencyEntry | null {
      const entry = store.get(key);
      if (entry === undefined) return null;
      return { ...entry, result: { ok: true, data: { ...entry.result.data } } };
    },
    set(key: string, entry: IdempotencyEntry): void {
      store.set(key, { ...entry, result: { ok: true, data: { ...entry.result.data } } });
    },
  };
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                             */
/* ------------------------------------------------------------------ */

const MOLD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
const OPERATOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,63}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,63}$/;
const REASON_MIN_LENGTH = 2;
const REASON_MAX_LENGTH = 200;

type ParseOutcome =
  | { ok: true; value: ReinstateRetiredRequest }
  | { ok: false; error: ReinstateRetiredError };

function asRecord(input: unknown): Record<string, unknown> | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return null;
  }
  return input as Record<string, unknown>;
}

function invalid(message: string): ParseOutcome {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message } };
}

function parseRequest(raw: unknown): ParseOutcome {
  const body = asRecord(raw);
  if (body === null) {
    return invalid('请求体必须是 JSON 对象');
  }

  const moldId = body['moldId'];
  if (typeof moldId !== 'string' || !MOLD_ID_PATTERN.test(moldId)) {
    return invalid('moldId 非法：需为 3-64 位字母、数字、下划线或中划线');
  }

  const operatorId = body['operatorId'];
  if (typeof operatorId !== 'string' || !OPERATOR_ID_PATTERN.test(operatorId)) {
    return invalid('operatorId 非法：需为 3-64 位字母、数字或 . _ : - 组合');
  }

  const requestId = body['requestId'];
  if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {
    return invalid('requestId 非法：幂等键需为 8-64 位字母、数字或 . _ : - 组合');
  }

  const rawReason = body['reason'];
  if (typeof rawReason !== 'string') {
    return invalid('reason 必填且必须为字符串');
  }
  const reason = rawReason.trim();
  if (reason.length < REASON_MIN_LENGTH || reason.length > REASON_MAX_LENGTH) {
    return invalid(`reason 长度需在 ${REASON_MIN_LENGTH}-${REASON_MAX_LENGTH} 个字符之间`);
  }

  const rawVersion = body['expectedVersion'];
  let expectedVersion: number | undefined;
  if (rawVersion !== undefined && rawVersion !== null) {
    if (typeof rawVersion !== 'number' || !Number.isInteger(rawVersion) || rawVersion < 1) {
      return invalid('expectedVersion 非法：必须为正整数');
    }
    expectedVersion = rawVersion;
  }

  const value: ReinstateRetiredRequest = { moldId, operatorId, reason, requestId };
  if (expectedVersion !== undefined) {
    value.expectedVersion = expectedVersion;
  }
  return { ok: true, value };
}

function fail(
  code: ReinstateRetiredErrorCode,
  message: string,
  details?: Record<string, string | number | boolean | null>,
): { ok: false; error: ReinstateRetiredError } {
  const error: ReinstateRetiredError = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { ok: false, error };
}

function fingerprintOf(req: ReinstateRetiredRequest): string {
  return JSON.stringify([req.moldId, req.operatorId, req.reason, req.expectedVersion ?? null]);
}

/* ------------------------------------------------------------------ */
/* handler（校验 + 编排） + service（业务规则）                          */
/* ------------------------------------------------------------------ */

export interface ReinstateRetiredDeps {
  repo?: MoldRepo;
  idempotency?: IdempotencyStore;
  now?: () => Date;
}

export type ReinstateRetiredHandler = (rawInput: unknown) => ReinstateRetiredResult;

export function createReinstateRetiredHandler(
  deps: ReinstateRetiredDeps = {},
): ReinstateRetiredHandler {
  const repo = deps.repo ?? createInMemoryMoldRepo();
  const idempotency = deps.idempotency ?? createInMemoryIdempotencyStore();
  const now = deps.now ?? ((): Date => new Date());

  return function handleReinstateRetired(rawInput: unknown): ReinstateRetiredResult {
    const parsed = parseRequest(rawInput);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    const req = parsed.value;
    const idempotencyKey = `mold.reinstateRetired:${req.requestId}`;
    const fingerprint = fingerprintOf(req);

    try {
      const cached = idempotency.get(idempotencyKey);
      if (cached !== null) {
        if (cached.fingerprint !== fingerprint) {
          return fail(
            'IDEMPOTENCY_CONFLICT',
            `requestId ${req.requestId} 已被不同参数的请求使用`,
            { requestId: req.requestId },
          );
        }
        return { ok: true, data: { ...cached.result.data, replayed: true } };
      }

      const mold = repo.findById(req.moldId);
      if (mold === null) {
        return fail('MOLD_NOT_FOUND', `模具 ${req.moldId} 不存在`, { moldId: req.moldId });
      }
      if (mold.status !== 'RETIRED') {
        return fail(
          'MOLD_NOT_RETIRED',
          `模具 ${req.moldId} 当前状态为 ${mold.status}，仅已停用模具可恢复`,
          { moldId: req.moldId, currentStatus: mold.status },
        );
      }
      if (req.expectedVersion !== undefined && req.expectedVersion !== mold.version) {
        return fail(
          'VERSION_CONFLICT',
          `模具 ${req.moldId} 版本已变更：期望 ${req.expectedVersion}，实际 ${mold.version}`,
          { moldId: req.moldId, expectedVersion: req.expectedVersion, actualVersion: mold.version },
        );
      }

      const timestamp = now().toISOString();
      const updated: MoldRecord = {
        moldId: mold.moldId,
        status: 'ACTIVE',
        retiredAt: null,
        reinstatedAt: timestamp,
        version: mold.version + 1,
        updatedAt: timestamp,
      };
      repo.save(updated);

      const data: ReinstateRetiredResponse = {
        moldId: updated.moldId,
        status: 'ACTIVE',
        reinstatedAt: timestamp,
        version: updated.version,
        replayed: false,
      };
      idempotency.set(idempotencyKey, { fingerprint, result: { ok: true, data }, storedAt: timestamp });
      return { ok: true, data };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return fail('INTERNAL_ERROR', `恢复模具失败：${message}`);
    }
  };
}

export const reinstateRetiredHandler: ReinstateRetiredHandler = createReinstateRetiredHandler();
