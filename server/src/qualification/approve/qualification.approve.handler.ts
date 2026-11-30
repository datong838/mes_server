import { randomUUID } from 'node:crypto';

/**
 * qualification.approve
 *
 * 审批资质（qualification）记录。
 *
 * 分层：
 *  - handler: 入参校验 + 编排 + 错误码
 *  - service: 业务规则（状态机、幂等）
 *  - repo:    数据访问（内存实现，接口与冻结表结构对齐，可替换为真实 DB）
 *
 * 冻结表结构（T-X0-ddl-gen 产出，字段以此为准）：
 *   qualification_record(
 *     id            uuid primary key,
 *     tenant_id     uuid not null,
 *     subject_id    uuid not null,
 *     status        text not null,      -- pending | approved | rejected
 *     approved_by   uuid null,
 *     approved_at   timestamptz null,
 *     remark        text null,
 *     version       integer not null default 1,
 *     updated_at    timestamptz not null
 *   )
 */

export type QualificationStatus = 'pending' | 'approved' | 'rejected';

export interface QualificationRecord {
  id: string;
  tenantId: string;
  subjectId: string;
  status: QualificationStatus;
  approvedBy: string | null;
  approvedAt: string | null;
  remark: string | null;
  version: number;
  updatedAt: string;
}

export interface ApproveRequest {
  tenantId: string;
  qualificationId: string;
  operatorId: string;
  /** 幂等键：同一 (tenantId, idempotencyKey) 重复提交返回首次结果 */
  idempotencyKey: string;
  remark?: string;
}

export interface ApproveResponse {
  qualificationId: string;
  status: QualificationStatus;
  approvedBy: string;
  approvedAt: string;
  version: number;
  /** true 表示命中幂等缓存，未产生新的状态变更 */
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/* -------------------------------------------------------------------------- */
/*                                   repo                                     */
/* -------------------------------------------------------------------------- */

export interface QualificationRepo {
  findById(tenantId: string, id: string): Promise<QualificationRecord | null>;
  /** 乐观锁更新：version 不匹配返回 null */
  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    patch: Pick<QualificationRecord, 'status' | 'approvedBy' | 'approvedAt' | 'remark' | 'updatedAt'>,
  ): Promise<QualificationRecord | null>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<ApproveResponse | null>;
  put(tenantId: string, key: string, value: ApproveResponse): Promise<void>;
}

export class InMemoryQualificationRepo implements QualificationRepo {
  private readonly rows = new Map<string, QualificationRecord>();

  constructor(seed: QualificationRecord[] = []) {
    for (const row of seed) {
      this.rows.set(this.key(row.tenantId, row.id), { ...row });
    }
  }

  private key(tenantId: string, id: string): string {
    return `${tenantId}::${id}`;
  }

  async findById(tenantId: string, id: string): Promise<QualificationRecord | null> {
    const row = this.rows.get(this.key(tenantId, id));
    return row ? { ...row } : null;
  }

  async updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    patch: Pick<QualificationRecord, 'status' | 'approvedBy' | 'approvedAt' | 'remark' | 'updatedAt'>,
  ): Promise<QualificationRecord | null> {
    const k = this.key(tenantId, id);
    const current = this.rows.get(k);
    if (!current || current.version !== expectedVersion) {
      return null;
    }
    const next: QualificationRecord = {
      ...current,
      status: patch.status,
      approvedBy: patch.approvedBy,
      approvedAt: patch.approvedAt,
      remark: patch.remark,
      updatedAt: patch.updatedAt,
      version: current.version + 1,
    };
    this.rows.set(k, next);
    return { ...next };
  }
}

export class InMemoryIdempotencyRepo implements IdempotencyRepo {
  private readonly store = new Map<string, ApproveResponse>();

  private key(tenantId: string, key: string): string {
    return `${tenantId}::${key}`;
  }

  async get(tenantId: string, key: string): Promise<ApproveResponse | null> {
    const v = this.store.get(this.key(tenantId, key));
    return v ? { ...v } : null;
  }

  async put(tenantId: string, key: string, value: ApproveResponse): Promise<void> {
    this.store.set(this.key(tenantId, key), { ...value });
  }
}

/* -------------------------------------------------------------------------- */
/*                                  service                                   */
/* -------------------------------------------------------------------------- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

export class QualificationApproveService {
  constructor(
    private readonly qualificationRepo: QualificationRepo,
    private readonly idempotencyRepo: IdempotencyRepo,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async approve(req: ApproveRequest): Promise<HandlerResult<ApproveResponse>> {
    // 1) 幂等命中直接返回
    const cached = await this.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
    if (cached) {
      if (cached.qualificationId !== req.qualificationId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey 已用于其他 qualificationId',
            details: { cachedQualificationId: cached.qualificationId },
          },
        };
      }
      return { ok: true, data: { ...cached, idempotentReplay: true } };
    }

    // 2) 读取记录
    const record = await this.qualificationRepo.findById(req.tenantId, req.qualificationId);
    if (!record) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'qualification 记录不存在',
          details: { qualificationId: req.qualificationId },
        },
      };
    }

    // 3) 状态机校验：仅 pending 可审批
    if (record.status !== 'pending') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT_STATE',
          message: `当前状态 ${record.status} 不允许审批`,
          details: { currentStatus: record.status },
        },
      };
    }

    // 4) 乐观锁更新
    const approvedAt = this.now().toISOString();
    const updated = await this.qualificationRepo.updateStatus(
      req.tenantId,
      req.qualificationId,
      record.version,
      {
        status: 'approved',
        approvedBy: req.operatorId,
        approvedAt,
        remark: req.remark ?? null,
        updatedAt: approvedAt,
      },
    );

    if (!updated) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT_STATE',
          message: '并发更新冲突，请重试',
          details: { expectedVersion: record.version },
        },
      };
    }

    const resp: ApproveResponse = {
      qualificationId: updated.id,
      status: updated.status,
      approvedBy: req.operatorId,
      approvedAt,
      version: updated.version,
      idempotentReplay: false,
    };

    await this.idempotencyRepo.put(req.tenantId, req.idempotencyKey, resp);
    return { ok: true, data: resp };
  }
}

/* -------------------------------------------------------------------------- */
/*                                  handler                                   */
/* -------------------------------------------------------------------------- */

export interface HandlerDeps {
  qualificationRepo: QualificationRepo;
  idempotencyRepo: IdempotencyRepo;
  now?: () => Date;
}

function validate(input: unknown): HandlerResult<ApproveRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: '请求体必须是对象' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId) || !UUID_RE.test(raw.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId 必须是合法 UUID' } };
  }
  if (!isNonEmptyString(raw.qualificationId) || !UUID_RE.test(raw.qualificationId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'qualificationId 必须是合法 UUID' },
    };
  }
  if (!isNonEmptyString(raw.operatorId) || !UUID_RE.test(raw.operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId 必须是合法 UUID' } };
  }
  if (!isNonEmptyString(raw.idempotencyKey) || raw.idempotencyKey.length > 128) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey 必须是非空字符串且长度<=128' },
    };
  }
  if (raw.remark !== undefined && raw.remark !== null && typeof raw.remark !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark 必须是字符串' } };
  }
  if (typeof raw.remark === 'string' && raw.remark.length > 512) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark 长度不能超过 512' } };
  }

  return {
    ok: true,
    data: {
      tenantId: raw.tenantId,
      qualificationId: raw.qualificationId,
      operatorId: raw.operatorId,
      idempotencyKey: raw.idempotencyKey,
      remark: typeof raw.remark === 'string' ? raw.remark : undefined,
    },
  };
}

export function createQualificationApproveHandler(deps: HandlerDeps) {
  const service = new QualificationApproveService(
    deps.qualificationRepo,
    deps.idempotencyRepo,
    deps.now,
  );

  return async function qualificationApprove(input: unknown): Promise<HandlerResult<ApproveResponse>> {
    const parsed = validate(input);
    if (!parsed.ok) {
      return parsed;
    }
    try {
      return await service.approve(parsed.data);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: '审批处理失败',
          details: { reason: err instanceof Error ? err.message : String(err) },
        },
      };
    }
  };
}

/** 便捷工厂：默认内存实现，便于本地/测试运行 */
export function createDefaultQualificationApproveHandler(seed: QualificationRecord[] = []) {
  return createQualificationApproveHandler({
    qualificationRepo: new InMemoryQualificationRepo(seed),
    idempotencyRepo: new InMemoryIdempotencyRepo(),
  });
}

export function newQualificationId(): string {
  return randomUUID();
}
