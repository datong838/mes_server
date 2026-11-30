import { createHash } from 'node:crypto';

/**
 * rule.publishApproved
 *
 * 发布一条规则版本：把处于 DRAFT 状态的规则版本置为 APPROVED（已发布）。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 数据访问通过注入的 RuleRepo 完成，便于测试与后续接入真实 DDL 表结构。
 */

export type RuleStatus = 'DRAFT' | 'APPROVED' | 'ARCHIVED';

export interface RuleVersionRecord {
  ruleId: string;
  version: number;
  status: RuleStatus;
  approvedAt: string | null;
  approvedBy: string | null;
}

export interface RuleRepo {
  findVersion(ruleId: string, version: number): Promise<RuleVersionRecord | null>;
  /** 原子地把 DRAFT 版本置为 APPROVED；返回更新后的记录，若状态不匹配返回 null。 */
  approveVersion(
    ruleId: string,
    version: number,
    approvedBy: string,
    approvedAt: string,
  ): Promise<RuleVersionRecord | null>;
}

export interface PublishApprovedRequest {
  ruleId: string;
  version: number;
  operatorId: string;
  /** 幂等键：同一 key 重复提交返回首次结果。 */
  idempotencyKey: string;
}

export interface PublishApprovedResponse {
  ruleId: string;
  version: number;
  status: RuleStatus;
  approvedAt: string;
  approvedBy: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'RULE_VERSION_NOT_FOUND'
  | 'RULE_VERSION_NOT_DRAFT'
  | 'CONCURRENT_MODIFICATION';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult =
  | { ok: true; data: PublishApprovedResponse }
  | { ok: false; error: HandlerError };

const RULE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

/** 幂等缓存：idempotencyKey -> 首次成功响应。 */
export interface IdempotencyStore {
  get(key: string): PublishApprovedResponse | undefined;
  set(key: string, value: PublishApprovedResponse): void;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly map = new Map<string, PublishApprovedResponse>();

  get(key: string): PublishApprovedResponse | undefined {
    return this.map.get(key);
  }

  set(key: string, value: PublishApprovedResponse): void {
    this.map.set(key, value);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validate(input: unknown): { ok: true; value: PublishApprovedRequest } | { ok: false; error: HandlerError } {
  if (!isPlainObject(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const { ruleId, version, operatorId, idempotencyKey } = input;

  if (typeof ruleId !== 'string' || !RULE_ID_RE.test(ruleId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'ruleId is invalid' } };
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'version must be a positive integer' } };
  }
  if (typeof operatorId !== 'string' || operatorId.trim().length === 0 || operatorId.length > 128) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is invalid' } };
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid' } };
  }

  return {
    ok: true,
    value: { ruleId, version, operatorId: operatorId.trim(), idempotencyKey },
  };
}

/** service：业务编排，负责状态机与幂等。 */
export class PublishApprovedService {
  constructor(
    private readonly repo: RuleRepo,
    private readonly idempotency: IdempotencyStore,
    private readonly clock: Clock = systemClock,
  ) {}

  async execute(req: PublishApprovedRequest): Promise<HandlerResult> {
    const cached = this.idempotency.get(req.idempotencyKey);
    if (cached) {
      return { ok: true, data: { ...cached, idempotentReplay: true } };
    }

    const existing = await this.repo.findVersion(req.ruleId, req.version);
    if (!existing) {
      return {
        ok: false,
        error: { code: 'RULE_VERSION_NOT_FOUND', message: `rule ${req.ruleId} version ${req.version} not found` },
      };
    }

    if (existing.status === 'APPROVED') {
      // 已发布：视为幂等成功，返回当前状态。
      const data: PublishApprovedResponse = {
        ruleId: existing.ruleId,
        version: existing.version,
        status: existing.status,
        approvedAt: existing.approvedAt ?? this.clock.now().toISOString(),
        approvedBy: existing.approvedBy ?? req.operatorId,
        idempotentReplay: true,
      };
      this.idempotency.set(req.idempotencyKey, data);
      return { ok: true, data };
    }

    if (existing.status !== 'DRAFT') {
      return {
        ok: false,
        error: {
          code: 'RULE_VERSION_NOT_DRAFT',
          message: `rule ${req.ruleId} version ${req.version} is ${existing.status}, only DRAFT can be approved`,
        },
      };
    }

    const approvedAt = this.clock.now().toISOString();
    const updated = await this.repo.approveVersion(req.ruleId, req.version, req.operatorId, approvedAt);
    if (!updated) {
      return {
        ok: false,
        error: {
          code: 'CONCURRENT_MODIFICATION',
          message: `rule ${req.ruleId} version ${req.version} was modified concurrently`,
        },
      };
    }

    const data: PublishApprovedResponse = {
      ruleId: updated.ruleId,
      version: updated.version,
      status: updated.status,
      approvedAt: updated.approvedAt ?? approvedAt,
      approvedBy: updated.approvedBy ?? req.operatorId,
      idempotentReplay: false,
    };
    this.idempotency.set(req.idempotencyKey, data);
    return { ok: true, data };
  }
}

/** handler：入参校验 + 编排。 */
export class PublishApprovedHandler {
  private readonly service: PublishApprovedService;

  constructor(repo: RuleRepo, idempotency: IdempotencyStore = new InMemoryIdempotencyStore(), clock: Clock = systemClock) {
    this.service = new PublishApprovedService(repo, idempotency, clock);
  }

  async handle(input: unknown): Promise<HandlerResult> {
    const parsed = validate(input);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    return this.service.execute(parsed.value);
  }
}

/** 内存 repo，供测试与本地运行使用；真实环境替换为基于冻结 DDL 的实现。 */
export class InMemoryRuleRepo implements RuleRepo {
  private readonly rows = new Map<string, RuleVersionRecord>();

  private key(ruleId: string, version: number): string {
    return `${ruleId}@${version}`;
  }

  seed(record: RuleVersionRecord): void {
    this.rows.set(this.key(record.ruleId, record.version), { ...record });
  }

  async findVersion(ruleId: string, version: number): Promise<RuleVersionRecord | null> {
    const row = this.rows.get(this.key(ruleId, version));
    return row ? { ...row } : null;
  }

  async approveVersion(
    ruleId: string,
    version: number,
    approvedBy: string,
    approvedAt: string,
  ): Promise<RuleVersionRecord | null> {
    const k = this.key(ruleId, version);
    const row = this.rows.get(k);
    if (!row || row.status !== 'DRAFT') {
      return null;
    }
    const next: RuleVersionRecord = { ...row, status: 'APPROVED', approvedAt, approvedBy };
    this.rows.set(k, next);
    return { ...next };
  }
}

/** 稳定指纹，便于日志与审计关联。 */
export function fingerprint(req: PublishApprovedRequest): string {
  return createHash('sha256')
    .update(`${req.ruleId}|${req.version}|${req.operatorId}|${req.idempotencyKey}`)
    .digest('hex');
}
