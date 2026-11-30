// cloud/kernel/action/contracts.ts
// 动作层契约：类型、错误码、校验工具。
// 本文件只定义类型与纯校验函数，不依赖运行时外部模块。

/** 动作名：小写字母开头，允许小写字母、数字、点、下划线、连字符，长度 1..128 */
export type ActionName = string;

/** 操作者：服务端鉴权后的主体标识 */
export interface Actor {
  /** 主体唯一 ID（用户/服务账号） */
  readonly id: string;
  /** 主体类型，例如 user / service / system */
  readonly kind: string;
  /** 租户/组织标识，可为空字符串表示全局 */
  readonly tenant: string;
  /** 角色列表，用于权限判定 */
  readonly roles: ReadonlyArray<string>;
}

/** 动作作用对象：被操作实体的最小描述 */
export interface ActionObject {
  /** 对象类型，例如 work-order / batch / material */
  readonly type: string;
  /** 对象唯一 ID */
  readonly id: string;
  /** 对象版本号，用于版本规则校验 */
  readonly version: number;
  /** 对象所属租户 */
  readonly tenant: string;
  /** 附加属性，只读 */
  readonly attributes: Readonly<Record<string, unknown>>;
}

/** 权限判定结果 */
export interface PermDecision {
  /** 是否允许 */
  readonly allow: boolean;
  /** 拒绝原因，allow 为 true 时为空字符串 */
  readonly reason: string;
}

/** 回执状态：accepted 新受理；duplicate 幂等重复；unknown 结果未知待对账 */
export type ReceiptStatus = 'accepted' | 'duplicate' | 'unknown';

/** 回执：一次写操作的凭据 */
export interface Receipt {
  /** 回执号，全局唯一 */
  readonly receiptId: string;
  /** 幂等键 */
  readonly idempotencyKey: string;
  /** 操作者 ID */
  readonly actorId: string;
  /** 对象类型 */
  readonly objectType: string;
  /** 对象 ID */
  readonly objectId: string;
  /** 回执状态 */
  readonly status: ReceiptStatus;
  /** 受理时间（ISO 8601） */
  readonly acceptedAt: string;
  /** 结果摘要，可为空字符串 */
  readonly summary: string;
}

/** 写操作结果 */
export interface WriteResult<T> {
  /** 是否成功 */
  readonly ok: boolean;
  /** 回执 */
  readonly receipt: Receipt;
  /** 业务数据，失败时为 null */
  readonly data: T | null;
  /** 错误信息，成功时为空字符串 */
  readonly error: string;
}

/** 版本规则：只增不改 */
export interface VersionRule {
  /** 当前版本 */
  readonly current: number;
  /** 期望的新版本 */
  readonly next: number;
  /** 是否允许覆盖（恒为 false，保留字段以对齐 schema） */
  readonly allowOverwrite: false;
}

/** 幂等性配置 */
export interface Idempotency {
  /** 幂等键 */
  readonly key: string;
  /** 幂等窗口（毫秒） */
  readonly ttlMs: number;
  /** 是否允许返回原回执 */
  readonly replay: boolean;
}

/** 权限网关：服务端七项 AND 校验 */
export interface PermGateway {
  /** 校验动作、操作者、对象是否允许 */
  check(action: ActionName, actor: Actor, object: ActionObject): PermDecision;
}

/** 动作错误码 */
export const ActionErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  UNKNOWN: 'UNKNOWN',
} as const;

export type ActionErrorCodeValue =
  (typeof ActionErrorCode)[keyof typeof ActionErrorCode];

/** 动作层统一错误 */
export class ActionError extends Error {
  public readonly code: ActionErrorCodeValue;
  public readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: ActionErrorCodeValue,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'ActionError';
    this.code = code;
    this.details = details;
    // 修复原型链，保证 instanceof 在编译目标下正确
    Object.setPrototypeOf(this, ActionError.prototype);
  }
}

/** 校验非空字符串 */
export function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new ActionError(
      ActionErrorCode.INVALID_ARGUMENT,
      `${field} 必须是字符串`,
      { field, actualType: typeof value },
    );
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ActionError(
      ActionErrorCode.INVALID_ARGUMENT,
      `${field} 不能为空字符串`,
      { field },
    );
  }
  return trimmed;
}

/** 校验正整数 */
export function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ActionError(
      ActionErrorCode.INVALID_ARGUMENT,
      `${field} 必须是正整数`,
      { field, actualValue: value },
    );
  }
  return value;
}

/** 校验 Actor */
export function requireActor(value: unknown): Actor {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ActionError(
      ActionErrorCode.INVALID_ARGUMENT,
      'actor 必须是对象',
      { actualType: typeof value },
    );
  }
  const raw = value as Record<string, unknown>;
  const id = requireNonEmptyString(raw.id, 'actor.id');
  const kind = requireNonEmptyString(raw.kind, 'actor.kind');
  const tenant = requireNonEmptyString(raw.tenant, 'actor.tenant');
  if (!Array.isArray(raw.roles)) {
    throw new ActionError(
      ActionErrorCode.INVALID_ARGUMENT,
      'actor.roles 必须是字符串数组',
      { field: 'actor.roles' },
    );
  }
  const roles: string[] = [];
  for (let i = 0; i < raw.roles.length; i += 1) {
    roles.push(requireNonEmptyString(raw.roles[i], `actor.roles[${i}]`));
  }
  return Object.freeze({ id, kind, tenant, roles: Object.freeze(roles) });
}

/** 校验 ActionObject */
export function requireObject(value: unknown): ActionObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ActionError(
      ActionErrorCode.INVALID_ARGUMENT,
      'object 必须是对象',
      { actualType: typeof value },
    );
  }
  const raw = value as Record<string, unknown>;
  const type = requireNonEmptyString(raw.type, 'object.type');
  const id = requireNonEmptyString(raw.id, 'object.id');
  const version = requirePositiveInt(raw.version, 'object.version');
  const tenant = requireNonEmptyString(raw.tenant, 'object.tenant');
  if (
    typeof raw.attributes !== 'object' ||
    raw.attributes === null ||
    Array.isArray(raw.attributes)
  ) {
    throw new ActionError(
      ActionErrorCode.INVALID_ARGUMENT,
      'object.attributes 必须是对象',
      { field: 'object.attributes' },
    );
  }
  const attributes = Object.freeze({
    ...(raw.attributes as Record<string, unknown>),
  });
  return Object.freeze({ type, id, version, tenant, attributes });
}

/** 动作名正则：小写字母开头，允许小写字母、数字、点、下划线、连字符 */
const ACTION_NAME_PATTERN = /^[a-z][a-z0-9._-]{0,127}$/;

/** 校验 ActionName */
export function requireActionName(value: unknown): ActionName {
  const name = requireNonEmptyString(value, 'action');
  if (!ACTION_NAME_PATTERN.test(name)) {
    throw new ActionError(
      ActionErrorCode.INVALID_ARGUMENT,
      'action 格式非法：需小写字母开头，仅含小写字母、数字、点、下划线、连字符，长度 1..128',
      { field: 'action', actualValue: name },
    );
  }
  return name;
}

/** 回执别名，保持与既有签名一致 */
export type ActionReceipt = Receipt;

/** 动作契约：一次动作调用的完整描述 */
export interface ActionContract {
  /** 动作名 */
  readonly action: ActionName;
  /** 操作者 */
  readonly actor: Actor;
  /** 作用对象 */
  readonly object: ActionObject;
  /** 幂等配置 */
  readonly idempotency: Idempotency;
  /** 版本规则 */
  readonly versionRule: VersionRule;
  /** 权限判定结果 */
  readonly decision: PermDecision;
}
