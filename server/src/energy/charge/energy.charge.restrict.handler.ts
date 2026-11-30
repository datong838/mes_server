import { randomUUID } from 'node:crypto';

/**
 * energy.charge.restrict
 *
 * 充电限制（restrict）业务：对某个充电会话/账户设置充电上限（功率/电量/时长），
 * 或解除限制。分层：handler（校验+编排） / service（业务） / repo（数据访问）。
 * 数据访问以可注入的 repo 接口实现，默认内存实现（不 mock 外部服务，纯本地状态）。
 */

export type ChargeRestrictScope = 'session' | 'account';

export type ChargeRestrictLimitType = 'power_kw' | 'energy_kwh' | 'duration_min';

export type ChargeRestrictAction = 'apply' | 'release';

export interface ChargeRestrictRequest {
  action: ChargeRestrictAction;
  scope: ChargeRestrictScope;
  targetId: string;
  limitType?: ChargeRestrictLimitType;
  limitValue?: number;
  reason?: string;
  requestId?: string;
}

export interface ChargeRestrictRecord {
  restrictId: string;
  scope: ChargeRestrictScope;
  targetId: string;
  limitType: ChargeRestrictLimitType;
  limitValue: number;
  reason: string;
  status: 'active' | 'released';
  createdAt: string;
  releasedAt: string | null;
}

export interface ChargeRestrictResponse {
  code: 'OK';
  restrictId: string;
  status: 'active' | 'released';
  scope: ChargeRestrictScope;
  targetId: string;
  limitType: ChargeRestrictLimitType;
  limitValue: number;
  idempotent: boolean;
}

export type ChargeRestrictErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT';

export interface ChargeRestrictError {
  code: ChargeRestrictErrorCode;
  message: string;
}

export type ChargeRestrictResult =
  | { ok: true; data: ChargeRestrictResponse }
  | { ok: false; error: ChargeRestrictError };

/** repo 层：数据访问接口 */
export interface ChargeRestrictRepo {
  findActiveByTarget(
    scope: ChargeRestrictScope,
    targetId: string,
  ): Promise<ChargeRestrictRecord | null>;
  findById(restrictId: string): Promise<ChargeRestrictRecord | null>;
  insert(record: ChargeRestrictRecord): Promise<void>;
  update(record: ChargeRestrictRecord): Promise<void>;
  findByRequestId(requestId: string): Promise<ChargeRestrictRecord | null>;
}

/** 默认内存 repo 实现 */
export class InMemoryChargeRestrictRepo implements ChargeRestrictRepo {
  private readonly byId = new Map<string, ChargeRestrictRecord>();
  private readonly requestIndex = new Map<string, string>();

  async findActiveByTarget(
    scope: ChargeRestrictScope,
    targetId: string,
  ): Promise<ChargeRestrictRecord | null> {
    for (const record of this.byId.values()) {
      if (
        record.scope === scope &&
        record.targetId === targetId &&
        record.status === 'active'
      ) {
        return { ...record };
      }
    }
    return null;
  }

  async findById(restrictId: string): Promise<ChargeRestrictRecord | null> {
    const record = this.byId.get(restrictId);
    return record ? { ...record } : null;
  }

  async insert(record: ChargeRestrictRecord): Promise<void> {
    this.byId.set(record.restrictId, { ...record });
  }

  async update(record: ChargeRestrictRecord): Promise<void> {
    this.byId.set(record.restrictId, { ...record });
  }

  async findByRequestId(requestId: string): Promise<ChargeRestrictRecord | null> {
    const restrictId = this.requestIndex.get(requestId);
    if (restrictId === undefined) {
      return null;
    }
    const record = this.byId.get(restrictId);
    return record ? { ...record } : null;
  }

  rememberRequest(requestId: string, restrictId: string): void {
    this.requestIndex.set(requestId, restrictId);
  }
}

export interface ChargeRestrictDeps {
  repo: ChargeRestrictRepo;
  newId?: () => string;
  now?: () => Date;
}

const LIMIT_TYPES: readonly ChargeRestrictLimitType[] = [
  'power_kw',
  'energy_kwh',
  'duration_min',
];

const SCOPES: readonly ChargeRestrictScope[] = ['session', 'account'];

const ACTIONS: readonly ChargeRestrictAction[] = ['apply', 'release'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isLimitType(value: unknown): value is ChargeRestrictLimitType {
  return typeof value === 'string' && (LIMIT_TYPES as readonly string[]).includes(value);
}

function isScope(value: unknown): value is ChargeRestrictScope {
  return typeof value === 'string' && (SCOPES as readonly string[]).includes(value);
}

function isAction(value: unknown): value is ChargeRestrictAction {
  return typeof value === 'string' && (ACTIONS as readonly string[]).includes(value);
}

function fail(code: ChargeRestrictErrorCode, message: string): ChargeRestrictResult {
  return { ok: false, error: { code, message } };
}

/** service 层：业务逻辑 */
export class ChargeRestrictService {
  private readonly repo: ChargeRestrictRepo;
  private readonly newId: () => string;
  private readonly now: () => Date;

  constructor(deps: ChargeRestrictDeps) {
    this.repo = deps.repo;
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? (() => new Date());
  }

  async apply(input: {
    scope: ChargeRestrictScope;
    targetId: string;
    limitType: ChargeRestrictLimitType;
    limitValue: number;
    reason: string;
    requestId: string | null;
  }): Promise<ChargeRestrictResult> {
    if (input.requestId !== null) {
      const existing = await this.repo.findByRequestId(input.requestId);
      if (existing !== null) {
        return {
          ok: true,
          data: {
            code: 'OK',
            restrictId: existing.restrictId,
            status: existing.status,
            scope: existing.scope,
            targetId: existing.targetId,
            limitType: existing.limitType,
            limitValue: existing.limitValue,
            idempotent: true,
          },
        };
      }
    }

    const active = await this.repo.findActiveByTarget(input.scope, input.targetId);
    if (active !== null) {
      return fail(
        'CONFLICT',
        `target ${input.scope}:${input.targetId} already has an active restriction ${active.restrictId}`,
      );
    }

    const record: ChargeRestrictRecord = {
      restrictId: this.newId(),
      scope: input.scope,
      targetId: input.targetId,
      limitType: input.limitType,
      limitValue: input.limitValue,
      reason: input.reason,
      status: 'active',
      createdAt: this.now().toISOString(),
      releasedAt: null,
    };
    await this.repo.insert(record);
    if (input.requestId !== null && this.repo instanceof InMemoryChargeRestrictRepo) {
      this.repo.rememberRequest(input.requestId, record.restrictId);
    }

    return {
      ok: true,
      data: {
        code: 'OK',
        restrictId: record.restrictId,
        status: record.status,
        scope: record.scope,
        targetId: record.targetId,
        limitType: record.limitType,
        limitValue: record.limitValue,
        idempotent: false,
      },
    };
  }

  async release(input: {
    scope: ChargeRestrictScope;
    targetId: string;
    requestId: string | null;
  }): Promise<ChargeRestrictResult> {
    if (input.requestId !== null) {
      const existing = await this.repo.findByRequestId(input.requestId);
      if (existing !== null) {
        return {
          ok: true,
          data: {
            code: 'OK',
            restrictId: existing.restrictId,
            status: existing.status,
            scope: existing.scope,
            targetId: existing.targetId,
            limitType: existing.limitType,
            limitValue: existing.limitValue,
            idempotent: true,
          },
        };
      }
    }

    const active = await this.repo.findActiveByTarget(input.scope, input.targetId);
    if (active === null) {
      return fail(
        'NOT_FOUND',
        `no active restriction for target ${input.scope}:${input.targetId}`,
      );
    }

    const released: ChargeRestrictRecord = {
      ...active,
      status: 'released',
      releasedAt: this.now().toISOString(),
    };
    await this.repo.update(released);
    if (input.requestId !== null && this.repo instanceof InMemoryChargeRestrictRepo) {
      this.repo.rememberRequest(input.requestId, released.restrictId);
    }

    return {
      ok: true,
      data: {
        code: 'OK',
        restrictId: released.restrictId,
        status: released.status,
        scope: released.scope,
        targetId: released.targetId,
        limitType: released.limitType,
        limitValue: released.limitValue,
        idempotent: false,
      },
    };
  }
}

/** handler 层：入参校验 + 编排 */
export async function handleEnergyChargeRestrict(
  raw: unknown,
  deps: ChargeRestrictDeps,
): Promise<ChargeRestrictResult> {
  if (raw === null || typeof raw !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const body = raw as Record<string, unknown>;

  if (!isAction(body.action)) {
    return fail('INVALID_ARGUMENT', `action must be one of ${ACTIONS.join(', ')}`);
  }
  if (!isScope(body.scope)) {
    return fail('INVALID_ARGUMENT', `scope must be one of ${SCOPES.join(', ')}`);
  }
  if (!isNonEmptyString(body.targetId)) {
    return fail('INVALID_ARGUMENT', 'targetId must be a non-empty string');
  }

  let requestId: string | null = null;
  if (body.requestId !== undefined && body.requestId !== null) {
    if (!isNonEmptyString(body.requestId)) {
      return fail('INVALID_ARGUMENT', 'requestId must be a non-empty string when provided');
    }
    requestId = body.requestId;
  }

  const service = new ChargeRestrictService(deps);

  if (body.action === 'release') {
    return service.release({
      scope: body.scope,
      targetId: body.targetId,
      requestId,
    });
  }

  if (!isLimitType(body.limitType)) {
    return fail('INVALID_ARGUMENT', `limitType must be one of ${LIMIT_TYPES.join(', ')}`);
  }
  if (typeof body.limitValue !== 'number' || !Number.isFinite(body.limitValue) || body.limitValue <= 0) {
    return fail('INVALID_ARGUMENT', 'limitValue must be a positive finite number');
  }

  let reason = '';
  if (body.reason !== undefined && body.reason !== null) {
    if (typeof body.reason !== 'string') {
      return fail('INVALID_ARGUMENT', 'reason must be a string when provided');
    }
    reason = body.reason;
  }

  return service.apply({
    scope: body.scope,
    targetId: body.targetId,
    limitType: body.limitType,
    limitValue: body.limitValue,
    reason,
    requestId,
  });
}
