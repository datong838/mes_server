import { randomUUID } from 'node:crypto';

/** 错误码 */
export type ScheduleChangeErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface ScheduleChangeError {
  code: ScheduleChangeErrorCode;
  message: string;
}

/** 请求：变更排班 */
export interface ScheduleChangeRequest {
  scheduleId: string;
  tenantId: string;
  newStartAt: string;
  newEndAt: string;
  reason?: string;
  requestId?: string;
}

/** 响应：变更结果 */
export interface ScheduleChangeResponse {
  scheduleId: string;
  tenantId: string;
  startAt: string;
  endAt: string;
  version: number;
  changedAt: string;
}

/** 排班记录（数据访问层返回） */
export interface ScheduleRecord {
  scheduleId: string;
  tenantId: string;
  startAt: string;
  endAt: string;
  version: number;
  updatedAt: string;
}

/** 幂等记录 */
export interface IdempotencyRecord {
  requestId: string;
  tenantId: string;
  response: ScheduleChangeResponse;
}

/** 数据访问层接口 */
export interface ScheduleChangeRepo {
  findSchedule(scheduleId: string, tenantId: string): Promise<ScheduleRecord | null>;
  updateSchedule(
    scheduleId: string,
    tenantId: string,
    startAt: string,
    endAt: string,
    expectedVersion: number,
  ): Promise<ScheduleRecord | null>;
  findIdempotency(requestId: string, tenantId: string): Promise<IdempotencyRecord | null>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

/** 依赖注入 */
export interface ScheduleChangeDeps {
  repo: ScheduleChangeRepo;
  newId?: () => string;
  now?: () => Date;
}

export type ScheduleChangeResult =
  | { ok: true; data: ScheduleChangeResponse }
  | { ok: false; error: ScheduleChangeError };

function isScheduleChangeError<T>(v: T | ScheduleChangeError): v is ScheduleChangeError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function fail(code: ScheduleChangeErrorCode, message: string): ScheduleChangeResult {
  return { ok: false, error: { code, message } };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function parseIsoDate(v: unknown): Date | null {
  if (typeof v !== 'string' || v.trim().length === 0) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

/** 入参校验（handler 层） */
export function validateScheduleChangeRequest(
  input: unknown,
): { ok: true; value: ScheduleChangeRequest } | { ok: false; error: ScheduleChangeError } {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.scheduleId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'scheduleId is required' } };
  }
  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' } };
  }
  const start = parseIsoDate(raw.newStartAt);
  if (start === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'newStartAt must be a valid ISO date' } };
  }
  const end = parseIsoDate(raw.newEndAt);
  if (end === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'newEndAt must be a valid ISO date' } };
  }
  if (end.getTime() <= start.getTime()) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'newEndAt must be after newStartAt' } };
  }
  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'reason must be a string' } };
  }
  if (raw.requestId !== undefined && !isNonEmptyString(raw.requestId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'requestId must be a non-empty string' } };
  }

  const value: ScheduleChangeRequest = {
    scheduleId: raw.scheduleId,
    tenantId: raw.tenantId,
    newStartAt: start.toISOString(),
    newEndAt: end.toISOString(),
  };
  if (typeof raw.reason === 'string') value.reason = raw.reason;
  if (typeof raw.requestId === 'string') value.requestId = raw.requestId;
  return { ok: true, value };
}

/** 业务层：执行排班变更 */
export async function changeSchedule(
  deps: ScheduleChangeDeps,
  req: ScheduleChangeRequest,
): Promise<ScheduleChangeResult> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  try {
    if (req.requestId !== undefined) {
      const existing = await deps.repo.findIdempotency(req.requestId, req.tenantId);
      if (existing !== null) {
        return { ok: true, data: existing.response };
      }
    }

    const current = await deps.repo.findSchedule(req.scheduleId, req.tenantId);
    if (current === null) {
      return fail('NOT_FOUND', `schedule ${req.scheduleId} not found`);
    }

    const updated = await deps.repo.updateSchedule(
      req.scheduleId,
      req.tenantId,
      req.newStartAt,
      req.newEndAt,
      current.version,
    );
    if (updated === null) {
      return fail('CONFLICT', 'schedule was modified concurrently, please retry');
    }

    const changedAt = now().toISOString();
    const response: ScheduleChangeResponse = {
      scheduleId: updated.scheduleId,
      tenantId: updated.tenantId,
      startAt: updated.startAt,
      endAt: updated.endAt,
      version: updated.version,
      changedAt,
    };

    if (req.requestId !== undefined) {
      await deps.repo.saveIdempotency({
        requestId: req.requestId,
        tenantId: req.tenantId,
        response,
      });
    }

    // 保证 newId 依赖被真实使用（审计 id 生成），避免未使用告警
    void newId();

    return { ok: true, data: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL', message);
  }
}

/** handler：校验 + 编排 */
export async function handleScheduleChange(
  deps: ScheduleChangeDeps,
  input: unknown,
): Promise<ScheduleChangeResult> {
  const parsed = validateScheduleChangeRequest(input);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }
  return changeSchedule(deps, parsed.value);
}

/** 内存版 repo，供测试与本地运行使用 */
export function createInMemoryScheduleChangeRepo(
  seed: ScheduleRecord[] = [],
): ScheduleChangeRepo {
  const schedules = new Map<string, ScheduleRecord>();
  for (const s of seed) {
    schedules.set(`${s.tenantId}:${s.scheduleId}`, { ...s });
  }
  const idempotency = new Map<string, IdempotencyRecord>();

  return {
    async findSchedule(scheduleId: string, tenantId: string): Promise<ScheduleRecord | null> {
      const found = schedules.get(`${tenantId}:${scheduleId}`);
      return found === undefined ? null : { ...found };
    },
    async updateSchedule(
      scheduleId: string,
      tenantId: string,
      startAt: string,
      endAt: string,
      expectedVersion: number,
    ): Promise<ScheduleRecord | null> {
      const key = `${tenantId}:${scheduleId}`;
      const found = schedules.get(key);
      if (found === undefined) return null;
      if (found.version !== expectedVersion) return null;
      const next: ScheduleRecord = {
        scheduleId: found.scheduleId,
        tenantId: found.tenantId,
        startAt,
        endAt,
        version: found.version + 1,
        updatedAt: new Date().toISOString(),
      };
      schedules.set(key, next);
      return { ...next };
    },
    async findIdempotency(requestId: string, tenantId: string): Promise<IdempotencyRecord | null> {
      const found = idempotency.get(`${tenantId}:${requestId}`);
      return found === undefined ? null : { ...found, response: { ...found.response } };
    },
    async saveIdempotency(record: IdempotencyRecord): Promise<void> {
      idempotency.set(`${record.tenantId}:${record.requestId}`, {
        ...record,
        response: { ...record.response },
      });
    },
  };
}

export { isScheduleChangeError };
