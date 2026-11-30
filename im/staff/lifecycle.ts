import { randomUUID } from 'node:crypto';

/**
 * T-Q3-lifecycle
 * 员工 IM 身份生命周期：入职开通 / 转岗 / 离职回收 / 复职。
 *
 * 依赖上游约定：
 * - T-Q1-staff-identity: 员工微信 unionid / 企微 userid → MES 工号 → IM UserID（m_ 前缀）三级绑定；
 *   角色直接取 MES IAM 岗位角色，群内不设访客角色，绑定须在已登录端确认工号。
 * - T-Q1-member-sync: 群成员 ↔ 统一身份目录双向同步。
 *
 * 本模块只负责生命周期状态机与编排，不直接访问外部系统，通过 deps 注入。
 */

export type StaffLifecycleState =
  | 'pending' // 已登记，尚未完成绑定确认
  | 'active' // 在职，IM 身份可用
  | 'suspended' // 转岗/停职，保留身份但降权
  | 'revoked'; // 离职，身份回收

export type StaffLifecycleAction =
  | 'onboard'
  | 'transfer'
  | 'suspend'
  | 'resume'
  | 'offboard';

export interface StaffIdentityRecord {
  /** MES 工号 */
  staffNo: string;
  /** IM UserID，m_ 前缀 */
  imUserId: string;
  /** 微信 unionid，可空 */
  unionId?: string;
  /** 企微 userid，可空 */
  corpUserId?: string;
  /** MES IAM 岗位角色，群内不设访客角色 */
  roles: string[];
  state: StaffLifecycleState;
  /** 版本号，用于幂等与并发控制 */
  version: number;
  updatedAt: string;
}

export interface LifecycleEvent {
  eventId: string;
  staffNo: string;
  action: StaffLifecycleAction;
  /** 目标角色（转岗时必填） */
  roles?: string[];
  /** 操作人（须为已登录端确认工号的员工） */
  operatorStaffNo: string;
  /** 幂等键 */
  idempotencyKey: string;
  occurredAt: string;
}

export type LifecycleErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'ILLEGAL_TRANSITION'
  | 'DUPLICATE_EVENT'
  | 'OPERATOR_NOT_AUTHORIZED'
  | 'BINDING_UNCONFIRMED';

export interface LifecycleError {
  code: LifecycleErrorCode;
  message: string;
}

export function isLifecycleError<T>(v: T | LifecycleError): v is LifecycleError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

export interface LifecycleDeps {
  /** 读取员工身份记录 */
  getRecord: (staffNo: string) => Promise<StaffIdentityRecord | null>;
  /** 保存员工身份记录 */
  saveRecord: (record: StaffIdentityRecord) => Promise<void>;
  /** 已处理事件幂等键查询 */
  hasProcessed: (idempotencyKey: string) => Promise<boolean>;
  /** 标记事件已处理 */
  markProcessed: (idempotencyKey: string) => Promise<void>;
  /** 校验操作人是否为已登录端确认工号的在职员工 */
  isOperatorAuthorized: (operatorStaffNo: string) => Promise<boolean>;
  /** 通知群成员同步（T-Q1-member-sync） */
  notifyMemberSync: (staffNo: string, imUserId: string, state: StaffLifecycleState) => Promise<void>;
  /** 生成新 IM UserID，默认 randomUUID */
  newId?: () => string;
  /** 当前时间，默认 new Date().toISOString */
  now?: () => string;
}

const IM_PREFIX = 'm_';

const ALLOWED_TRANSITIONS: Record<StaffLifecycleAction, StaffLifecycleState[]> = {
  onboard: ['pending', 'revoked'],
  transfer: ['active', 'suspended'],
  suspend: ['active'],
  resume: ['suspended'],
  offboard: ['active', 'suspended', 'pending'],
};

const TARGET_STATE: Record<StaffLifecycleAction, StaffLifecycleState> = {
  onboard: 'active',
  transfer: 'active',
  suspend: 'suspended',
  resume: 'active',
  offboard: 'revoked',
};

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateEvent(event: LifecycleEvent): LifecycleError | null {
  if (event == null || typeof event !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'event 必须为对象' };
  }
  if (!isNonEmptyString(event.staffNo)) {
    return { code: 'INVALID_ARGUMENT', message: 'staffNo 不能为空' };
  }
  if (!isNonEmptyString(event.operatorStaffNo)) {
    return { code: 'INVALID_ARGUMENT', message: 'operatorStaffNo 不能为空' };
  }
  if (!isNonEmptyString(event.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey 不能为空' };
  }
  if (!isNonEmptyString(event.eventId)) {
    return { code: 'INVALID_ARGUMENT', message: 'eventId 不能为空' };
  }
  if (!isNonEmptyString(event.occurredAt)) {
    return { code: 'INVALID_ARGUMENT', message: 'occurredAt 不能为空' };
  }
  const actions: StaffLifecycleAction[] = ['onboard', 'transfer', 'suspend', 'resume', 'offboard'];
  if (!actions.includes(event.action)) {
    return { code: 'INVALID_ARGUMENT', message: `未知 action: ${String(event.action)}` };
  }
  if (event.action === 'transfer') {
    if (!Array.isArray(event.roles) || event.roles.length === 0) {
      return { code: 'INVALID_ARGUMENT', message: 'transfer 必须提供非空 roles' };
    }
    if (event.roles.some((r) => !isNonEmptyString(r))) {
      return { code: 'INVALID_ARGUMENT', message: 'roles 含非法角色' };
    }
  }
  if (event.roles != null && !Array.isArray(event.roles)) {
    return { code: 'INVALID_ARGUMENT', message: 'roles 必须为数组' };
  }
  return null;
}

function makeImUserId(newId: () => string): string {
  const raw = newId();
  return raw.startsWith(IM_PREFIX) ? raw : `${IM_PREFIX}${raw}`;
}

export interface LifecycleResult {
  record: StaffIdentityRecord;
  /** 是否命中幂等（重复提交） */
  idempotent: boolean;
}

/**
 * 处理一条员工生命周期事件。
 * 返回 LifecycleResult 或 LifecycleError（用 isLifecycleError 判别）。
 */
export async function applyLifecycleEvent(
  deps: LifecycleDeps,
  event: LifecycleEvent,
): Promise<LifecycleResult | LifecycleError> {
  const invalid = validateEvent(event);
  if (invalid !== null) {
    return invalid;
  }

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date().toISOString());

  // 幂等：重复提交直接返回当前记录
  if (await deps.hasProcessed(event.idempotencyKey)) {
    const existing = await deps.getRecord(event.staffNo);
    if (existing == null) {
      return { code: 'DUPLICATE_EVENT', message: `事件 ${event.idempotencyKey} 已处理但记录缺失` };
    }
    return { record: existing, idempotent: true };
  }

  // 操作人须为已登录端确认工号的在职员工
  const authorized = await deps.isOperatorAuthorized(event.operatorStaffNo);
  if (!authorized) {
    return {
      code: 'OPERATOR_NOT_AUTHORIZED',
      message: `操作人 ${event.operatorStaffNo} 未通过已登录端工号确认`,
    };
  }

  const current = await deps.getRecord(event.staffNo);

  if (event.action === 'onboard') {
    if (current != null && !ALLOWED_TRANSITIONS.onboard.includes(current.state)) {
      return {
        code: 'ILLEGAL_TRANSITION',
        message: `onboard 不允许从 ${current.state} 迁移`,
      };
    }
    if (current != null && current.state === 'pending' && current.imUserId.length === 0) {
      return { code: 'BINDING_UNCONFIRMED', message: '绑定未在已登录端确认工号' };
    }
    const imUserId = current != null && current.imUserId.length > 0 ? current.imUserId : makeImUserId(newId);
    const record: StaffIdentityRecord = {
      staffNo: event.staffNo,
      imUserId,
      unionId: current?.unionId,
      corpUserId: current?.corpUserId,
      roles: event.roles != null && event.roles.length > 0 ? [...event.roles] : current?.roles ?? [],
      state: TARGET_STATE.onboard,
      version: (current?.version ?? 0) + 1,
      updatedAt: now(),
    };
    await deps.saveRecord(record);
    await deps.markProcessed(event.idempotencyKey);
    await deps.notifyMemberSync(record.staffNo, record.imUserId, record.state);
    return { record, idempotent: false };
  }

  if (current == null) {
    return { code: 'NOT_FOUND', message: `员工 ${event.staffNo} 不存在` };
  }

  const allowed = ALLOWED_TRANSITIONS[event.action];
  if (!allowed.includes(current.state)) {
    return {
      code: 'ILLEGAL_TRANSITION',
      message: `${event.action} 不允许从 ${current.state} 迁移`,
    };
  }

  const nextRoles =
    event.action === 'transfer' && event.roles != null && event.roles.length > 0
      ? [...event.roles]
      : [...current.roles];

  const record: StaffIdentityRecord = {
    staffNo: current.staffNo,
    imUserId: current.imUserId,
    unionId: current.unionId,
    corpUserId: current.corpUserId,
    roles: nextRoles,
    state: TARGET_STATE[event.action],
    version: current.version + 1,
    updatedAt: now(),
  };

  await deps.saveRecord(record);
  await deps.markProcessed(event.idempotencyKey);
  await deps.notifyMemberSync(record.staffNo, record.imUserId, record.state);
  return { record, idempotent: false };
}

/** 便捷：判断记录是否可参与群聊（群内不设访客角色） */
export function canJoinGroup(record: StaffIdentityRecord): boolean {
  return record.state === 'active' && record.roles.length > 0;
}
