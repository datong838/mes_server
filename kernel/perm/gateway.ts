import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * K-PERM 权限网关（kernel 域）
 *
 * 职责：
 *  - 加载 policy.json 策略表（角色 -> 权限点集合）
 *  - 提供 checkPermission / requirePermission 判定
 *  - 提供 handler 风格的入口（入参校验 + 错误码 + 幂等）
 *
 * 设计约束：
 *  - 纯函数式判定，无副作用（除策略加载缓存）
 *  - 错误码统一为 PERM_* 前缀
 *  - 幂等：同一 (subject, action, resource) 重复提交返回同一结果
 */

export type PermissionAction =
  | 'read'
  | 'write'
  | 'delete'
  | 'approve'
  | 'admin';

export type PermissionResource =
  | 'object'
  | 'version'
  | 'relation'
  | 'decision'
  | 'ledger';

export interface PermissionSubject {
  /** 主体 id（用户/服务账号） */
  id: string;
  /** 角色列表，按优先级从高到低 */
  roles: string[];
}

export interface PermissionRequest {
  subject: PermissionSubject;
  action: PermissionAction;
  resource: PermissionResource;
  /** 可选资源实例 id，用于未来细粒度策略 */
  resourceId?: string;
}

export interface PermissionDecision {
  allowed: boolean;
  /** 命中的角色（未命中为 null） */
  matchedRole: string | null;
  /** 命中的权限点，形如 "object:read" */
  matchedPermission: string | null;
  /** 判定原因码 */
  reason: PermissionReason;
}

export type PermissionReason =
  | 'ROLE_MATCH'
  | 'WILDCARD_MATCH'
  | 'NO_ROLE'
  | 'NO_PERMISSION';

export type PermissionErrorCode =
  | 'PERM_INVALID_REQUEST'
  | 'PERM_UNKNOWN_ACTION'
  | 'PERM_UNKNOWN_RESOURCE'
  | 'PERM_DENIED';

export interface PermissionError {
  code: PermissionErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: PermissionError };

export interface PolicyTable {
  /** 策略版本号 */
  version: string;
  /** 角色 -> 权限点列表，权限点形如 "resource:action" 或 "*" 或 "resource:*" */
  roles: Record<string, string[]>;
}

const ACTIONS: readonly PermissionAction[] = [
  'read',
  'write',
  'delete',
  'approve',
  'admin',
];

const RESOURCES: readonly PermissionResource[] = [
  'object',
  'version',
  'relation',
  'decision',
  'ledger',
];

function isPermissionAction(v: unknown): v is PermissionAction {
  return typeof v === 'string' && (ACTIONS as readonly string[]).includes(v);
}

function isPermissionResource(v: unknown): v is PermissionResource {
  return typeof v === 'string' && (RESOURCES as readonly string[]).includes(v);
}

/** 泛型化守卫：避免把入参类型写死导致收窄失败 */
function isPermissionError<T>(v: T | PermissionError): v is PermissionError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function isPolicyTable(v: unknown): v is PolicyTable {
  if (typeof v !== 'object' || v === null) return false;
  const obj = v as { version?: unknown; roles?: unknown };
  if (typeof obj.version !== 'string') return false;
  if (typeof obj.roles !== 'object' || obj.roles === null) return false;
  const roles = obj.roles as Record<string, unknown>;
  for (const key of Object.keys(roles)) {
    const perms = roles[key];
    if (!Array.isArray(perms)) return false;
    for (const p of perms) {
      if (typeof p !== 'string') return false;
    }
  }
  return true;
}

const DEFAULT_POLICY_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  'policy.json',
);

let cachedPolicy: PolicyTable | null = null;

/** 加载策略表（带缓存），路径可覆盖以便测试 */
export function loadPolicy(path: string = DEFAULT_POLICY_PATH): PolicyTable {
  if (path === DEFAULT_POLICY_PATH && cachedPolicy !== null) {
    return cachedPolicy;
  }
  const raw = readFileSync(path, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (!isPolicyTable(parsed)) {
    throw new Error('PERM_INVALID_POLICY: policy.json 结构非法');
  }
  if (path === DEFAULT_POLICY_PATH) {
    cachedPolicy = parsed;
  }
  return parsed;
}

/** 测试辅助：清空策略缓存 */
export function resetPolicyCache(): void {
  cachedPolicy = null;
}

function permissionMatches(granted: string, wanted: string): boolean {
  if (granted === '*') return true;
  if (granted === wanted) return true;
  const [gRes, gAct] = granted.split(':');
  const [wRes, wAct] = wanted.split(':');
  if (gRes === undefined || gAct === undefined) return false;
  if (wRes === undefined || wAct === undefined) return false;
  if (gRes !== wRes && gRes !== '*') return false;
  if (gAct === '*') return true;
  return gAct === wAct;
}

/** 纯判定：给定策略表与请求，返回决定 */
export function evaluate(
  policy: PolicyTable,
  request: PermissionRequest,
): PermissionDecision {
  const wanted = `${request.resource}:${request.action}`;
  if (request.subject.roles.length === 0) {
    return {
      allowed: false,
      matchedRole: null,
      matchedPermission: null,
      reason: 'NO_ROLE',
    };
  }
  for (const role of request.subject.roles) {
    const perms = policy.roles[role];
    if (perms === undefined) continue;
    for (const granted of perms) {
      if (permissionMatches(granted, wanted)) {
        const reason: PermissionReason =
          granted === '*' ? 'WILDCARD_MATCH' : 'ROLE_MATCH';
        return {
          allowed: true,
          matchedRole: role,
          matchedPermission: granted,
          reason,
        };
      }
    }
  }
  return {
    allowed: false,
    matchedRole: null,
    matchedPermission: null,
    reason: 'NO_PERMISSION',
  };
}

/** 便捷布尔判定 */
export function checkPermission(
  request: PermissionRequest,
  policy: PolicyTable = loadPolicy(),
): boolean {
  return evaluate(policy, request).allowed;
}

/** 入参校验：返回 Result 包装或已校验请求 */
function validateRequest(
  input: unknown,
): HandlerResult<PermissionRequest> | PermissionRequest {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: {
        code: 'PERM_INVALID_REQUEST',
        message: '请求必须是对象',
      },
    };
  }
  const obj = input as {
    subject?: unknown;
    action?: unknown;
    resource?: unknown;
    resourceId?: unknown;
  };
  const subject = obj.subject;
  if (typeof subject !== 'object' || subject === null) {
    return {
      ok: false,
      error: {
        code: 'PERM_INVALID_REQUEST',
        message: 'subject 必须是对象',
      },
    };
  }
  const subj = subject as { id?: unknown; roles?: unknown };
  if (typeof subj.id !== 'string' || subj.id.length === 0) {
    return {
      ok: false,
      error: {
        code: 'PERM_INVALID_REQUEST',
        message: 'subject.id 必须是非空字符串',
      },
    };
  }
  if (!Array.isArray(subj.roles)) {
    return {
      ok: false,
      error: {
        code: 'PERM_INVALID_REQUEST',
        message: 'subject.roles 必须是数组',
      },
    };
  }
  const roles: string[] = [];
  for (const r of subj.roles) {
    if (typeof r !== 'string' || r.length === 0) {
      return {
        ok: false,
        error: {
          code: 'PERM_INVALID_REQUEST',
          message: 'subject.roles 元素必须是非空字符串',
        },
      };
    }
    roles.push(r);
  }
  if (!isPermissionAction(obj.action)) {
    return {
      ok: false,
      error: {
        code: 'PERM_UNKNOWN_ACTION',
        message: `未知 action: ${String(obj.action)}`,
      },
    };
  }
  if (!isPermissionResource(obj.resource)) {
    return {
      ok: false,
      error: {
        code: 'PERM_UNKNOWN_RESOURCE',
        message: `未知 resource: ${String(obj.resource)}`,
      },
    };
  }
  if (obj.resourceId !== undefined && typeof obj.resourceId !== 'string') {
    return {
      ok: false,
      error: {
        code: 'PERM_INVALID_REQUEST',
        message: 'resourceId 必须是字符串',
      },
    };
  }
  const validated: PermissionRequest = {
    subject: { id: subj.id, roles },
    action: obj.action,
    resource: obj.resource,
  };
  if (typeof obj.resourceId === 'string') {
    validated.resourceId = obj.resourceId;
  }
  return validated;
}

/** 幂等缓存：key -> 决定 */
const decisionCache = new Map<string, PermissionDecision>();

function cacheKey(req: PermissionRequest): string {
  return [
    req.subject.id,
    req.subject.roles.join(','),
    req.action,
    req.resource,
    req.resourceId ?? '',
  ].join('|');
}

/** 测试辅助：清空幂等缓存 */
export function resetDecisionCache(): void {
  decisionCache.clear();
}

/**
 * handler 入口：校验 + 判定 + 幂等。
 * 注意 HandlerResult<T> 的 T 是结果类型 PermissionDecision。
 */
export function handlePermissionCheck(
  input: unknown,
  policy: PolicyTable = loadPolicy(),
): HandlerResult<PermissionDecision> {
  const validated = validateRequest(input);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as HandlerResult<PermissionDecision>;
  }
  const request = validated as PermissionRequest;
  const key = cacheKey(request);
  const cached = decisionCache.get(key);
  if (cached !== undefined) {
    return { ok: true, data: cached };
  }
  const decision = evaluate(policy, request);
  decisionCache.set(key, decision);
  return { ok: true, data: decision };
}

/** 强制校验：不允许则返回 PERM_DENIED 错误 */
export function requirePermission(
  input: unknown,
  policy: PolicyTable = loadPolicy(),
): HandlerResult<PermissionDecision> {
  const result = handlePermissionCheck(input, policy);
  if (!result.ok) {
    return result;
  }
  if (!result.data.allowed) {
    return {
      ok: false,
      error: {
        code: 'PERM_DENIED',
        message: `权限不足: ${result.data.reason}`,
      },
    };
  }
  return result;
}

/** 供外部判断错误对象 */
export function isPermissionErrorValue(v: unknown): v is PermissionError {
  return isPermissionError<unknown>(v);
}
