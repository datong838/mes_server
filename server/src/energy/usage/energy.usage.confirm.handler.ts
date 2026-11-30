import { randomUUID } from 'node:crypto';

/**
 * energy.usage.confirm
 *
 * 确认一条能耗用量记录（usage record），把 staging 中的用量行置为 confirmed，
 * 并写入确认审计信息。分层：handler（校验+编排） / service（业务） / repo（数据访问）。
 *
 * 错误码：
 *  - INVALID_ARGUMENT   入参非法
 *  - NOT_FOUND          用量记录不存在
 *  - CONFLICT           状态不允许确认 / 幂等键冲突
 *  - INTERNAL           未预期错误
 */

export type EnergyUsageConfirmErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface EnergyUsageConfirmError {
  code: EnergyUsageConfirmErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface EnergyUsageConfirmRequest {
  /** 用量记录 ID */
  usageId: string;
  /** 确认人 */
  confirmedBy: string;
  /** 幂等键，重复提交同一键返回首次结果 */
  idempotencyKey: string;
  /** 可选备注 */
  remark?: string;
}

export interface EnergyUsageConfirmResponse {
  usageId: string;
  status: 'confirmed';
  confirmedBy: string;
  confirmedAt: string;
  /** 是否命中幂等（true 表示重复提交，返回既有结果） */
  idempotentReplay: boolean;
}

export type EnergyUsageConfirmResult =
  | { ok: true; data: EnergyUsageConfirmResponse }
  | { ok: false; error: EnergyUsageConfirmError };

/** 用量记录状态 */
export type UsageRecordStatus = 'staging' | 'confirmed' | 'rejected';

export interface UsageRecord {
  usageId: string;
  status: UsageRecordStatus;
  confirmedBy: string | null;
  confirmedAt: string | null;
}

export interface ConfirmAuditEntry {
  usageId: string;
  idempotencyKey: string;
  confirmedBy: string;
  confirmedAt: string;
  remark: string | null;
}

/** repo 层接口（数据访问） */
export interface EnergyUsageConfirmRepo {
  findUsageRecord(usageId: string): Promise<UsageRecord | null>;
  findAuditByIdempotencyKey(idempotencyKey: string): Promise<ConfirmAuditEntry | null>;
  markConfirmed(
    usageId: string,
    confirmedBy: string,
    confirmedAt: string,
  ): Promise<UsageRecord>;
  insertAudit(entry: ConfirmAuditEntry): Promise<void>;
}

export interface EnergyUsageConfirmDeps {
  repo: EnergyUsageConfirmRepo;
  /** 时钟，默认 () => new Date() */
  now?: () => Date;
  /** ID 生成器（保留扩展位），默认 randomUUID */
  newId?: () => string;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isRecordLike(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function invalid(message: string, details?: Record<string, unknown>): EnergyUsageConfirmResult {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

/**
 * 入参校验：返回规范化后的请求或错误结果。
 * 注意：入参静态类型已强类型化，这里只做运行时判空/类型收窄，不改变静态类型。
 */
export function validateConfirmRequest(
  input: unknown,
): { ok: true; value: EnergyUsageConfirmRequest } | { ok: false; error: EnergyUsageConfirmError } {
  if (!isRecordLike(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const usageId = input['usageId'];
  const confirmedBy = input['confirmedBy'];
  const idempotencyKey = input['idempotencyKey'];
  const remark = input['remark'];

  if (!isNonEmptyString(usageId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'usageId is required', details: { field: 'usageId' } } };
  }
  if (!isNonEmptyString(confirmedBy)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'confirmedBy is required', details: { field: 'confirmedBy' } } };
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required', details: { field: 'idempotencyKey' } } };
  }
  if (remark !== undefined && remark !== null && typeof remark !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string', details: { field: 'remark' } } };
  }

  const value: EnergyUsageConfirmRequest = {
    usageId: usageId.trim(),
    confirmedBy: confirmedBy.trim(),
    idempotencyKey: idempotencyKey.trim(),
  };
  if (typeof remark === 'string' && remark.trim().length > 0) {
    value.remark = remark.trim();
  }
  return { ok: true, value };
}

/** service 层：业务编排 */
export async function confirmUsage(
  req: EnergyUsageConfirmRequest,
  deps: EnergyUsageConfirmDeps,
): Promise<EnergyUsageConfirmResult> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  try {
    // 幂等：先查审计表
    const existingAudit = await deps.repo.findAuditByIdempotencyKey(req.idempotencyKey);
    if (existingAudit) {
      if (existingAudit.usageId !== req.usageId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'idempotencyKey already used for another usage record',
            details: { idempotencyKey: req.idempotencyKey, usageId: existingAudit.usageId },
          },
        };
      }
      return {
        ok: true,
        data: {
          usageId: existingAudit.usageId,
          status: 'confirmed',
          confirmedBy: existingAudit.confirmedBy,
          confirmedAt: existingAudit.confirmedAt,
          idempotentReplay: true,
        },
      };
    }

    const record = await deps.repo.findUsageRecord(req.usageId);
    if (!record) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'usage record not found', details: { usageId: req.usageId } },
      };
    }
    if (record.status === 'rejected') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'usage record has been rejected and cannot be confirmed',
          details: { usageId: req.usageId, status: record.status },
        },
      };
    }

    const confirmedAt = now().toISOString();
    const updated = await deps.repo.markConfirmed(req.usageId, req.confirmedBy, confirmedAt);

    const audit: ConfirmAuditEntry = {
      usageId: updated.usageId,
      idempotencyKey: req.idempotencyKey,
      confirmedBy: req.confirmedBy,
      confirmedAt,
      remark: req.remark ?? null,
    };
    // newId 保留为扩展位（例如未来审计行主键），此处确保其可用且不产生未使用告警
    void newId;
    await deps.repo.insertAudit(audit);

    return {
      ok: true,
      data: {
        usageId: updated.usageId,
        status: 'confirmed',
        confirmedBy: req.confirmedBy,
        confirmedAt,
        idempotentReplay: false,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

/** handler 层：入参校验 + 编排 */
export async function handleEnergyUsageConfirm(
  input: unknown,
  deps: EnergyUsageConfirmDeps,
): Promise<EnergyUsageConfirmResult> {
  const validated = validateConfirmRequest(input);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  return confirmUsage(validated.value, deps);
}

/** 内存 repo，供测试与本地运行使用 */
export function createInMemoryRepo(seed: UsageRecord[] = []): EnergyUsageConfirmRepo {
  const records = new Map<string, UsageRecord>();
  for (const r of seed) {
    records.set(r.usageId, { ...r });
  }
  const audits = new Map<string, ConfirmAuditEntry>();

  return {
    async findUsageRecord(usageId: string): Promise<UsageRecord | null> {
      const found = records.get(usageId);
      return found ? { ...found } : null;
    },
    async findAuditByIdempotencyKey(idempotencyKey: string): Promise<ConfirmAuditEntry | null> {
      const found = audits.get(idempotencyKey);
      return found ? { ...found } : null;
    },
    async markConfirmed(
      usageId: string,
      confirmedBy: string,
      confirmedAt: string,
    ): Promise<UsageRecord> {
      const found = records.get(usageId);
      if (!found) {
        throw new Error(`usage record not found: ${usageId}`);
      }
      const updated: UsageRecord = {
        usageId: found.usageId,
        status: 'confirmed',
        confirmedBy,
        confirmedAt,
      };
      records.set(usageId, updated);
      return { ...updated };
    },
    async insertAudit(entry: ConfirmAuditEntry): Promise<void> {
      audits.set(entry.idempotencyKey, { ...entry });
    },
  };
}
