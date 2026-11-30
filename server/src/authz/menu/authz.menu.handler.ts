import type { IncomingMessage, ServerResponse } from 'node:http';

export interface MenuNode {
  /** 菜单唯一 id */
  id: string;
  /** 菜单标题 */
  title: string;
  /** 所属 module（用于 entitlement 过滤） */
  module: string;
  /** 可见角色；为空数组表示所有角色可见 */
  roles: string[];
  /** 子菜单 */
  children?: MenuNode[];
}

export interface MenuContext {
  /** 已开通 module 集合（来自 T-authz.entitlement） */
  entitledModules: string[];
  /** 当前用户角色（来自 T-auth.whoami） */
  roles: string[];
}

export interface MenuResponse {
  code: 0;
  data: { menus: MenuNode[] };
}

export interface MenuErrorResponse {
  code: MenuErrorCodeValue;
  message: string;
}

export type MenuHttpResponse = MenuResponse | MenuErrorResponse;

export const MenuErrorCode = {
  INVALID_CONTEXT: 40001,
  UPSTREAM_FAILED: 50201,
  METHOD_NOT_ALLOWED: 40501,
  INTERNAL_ERROR: 50000,
} as const;

/** 错误码的具体值联合（40001 | 50201 | ...）。
 *  2026-11-30：原 `code: number` 写宽了，联合类型 MenuResponse|MenuErrorResponse
 *  因此无法被 `code === 0` 收窄（number 包含 0），测试只能靠 as 强转。
 *  收窄成字面量后，`code === 0` 能正确判别成功/失败分支。 */
export type MenuErrorCodeValue = (typeof MenuErrorCode)[keyof typeof MenuErrorCode];

export const MENU_CATALOG: readonly MenuNode[] = [
  {
    id: 'dashboard',
    title: '工作台',
    module: 'core',
    roles: [],
  },
  {
    id: 'authz',
    title: '权限中心',
    module: 'authz',
    roles: ['admin', 'security'],
    children: [
      {
        id: 'authz.users',
        title: '用户管理',
        module: 'authz',
        roles: ['admin'],
      },
      {
        id: 'authz.roles',
        title: '角色管理',
        module: 'authz',
        roles: ['admin', 'security'],
      },
      {
        id: 'authz.entitlement',
        title: '开通管理',
        module: 'entitlement',
        roles: ['admin'],
      },
    ],
  },
  {
    id: 'mes',
    title: '制造执行',
    module: 'mes',
    roles: ['admin', 'operator'],
    children: [
      {
        id: 'mes.orders',
        title: '工单',
        module: 'mes',
        roles: ['admin', 'operator'],
      },
      {
        id: 'mes.reports',
        title: '报表',
        module: 'report',
        roles: ['admin'],
      },
    ],
  },
  {
    id: 'settings',
    title: '系统设置',
    module: 'settings',
    roles: ['admin'],
  },
];

export class MenuValidationError extends Error {
  readonly code: MenuErrorCodeValue;

  constructor(message: string, code: MenuErrorCodeValue = MenuErrorCode.INVALID_CONTEXT) {
    super(message);
    this.name = 'MenuValidationError';
    this.code = code;
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function validateMenuContext(input: unknown): MenuContext {
  if (input == null || typeof input !== 'object') {
    throw new MenuValidationError('menu context must be an object');
  }
  const record = input as { entitledModules?: unknown; roles?: unknown };
  if (!isStringArray(record.entitledModules)) {
    throw new MenuValidationError('entitledModules must be a string array');
  }
  if (!isStringArray(record.roles)) {
    throw new MenuValidationError('roles must be a string array');
  }
  return {
    entitledModules: record.entitledModules.slice(),
    roles: record.roles.slice(),
  };
}

function isRoleVisible(node: MenuNode, roles: ReadonlySet<string>): boolean {
  if (node.roles.length === 0) {
    return true;
  }
  return node.roles.some((role) => roles.has(role));
}

export function filterMenuTree(
  nodes: readonly MenuNode[],
  entitledModules: ReadonlySet<string>,
  roles: ReadonlySet<string>,
): MenuNode[] {
  const result: MenuNode[] = [];
  for (const node of nodes) {
    if (!entitledModules.has(node.module)) {
      continue;
    }
    if (!isRoleVisible(node, roles)) {
      continue;
    }
    const filteredChildren = node.children
      ? filterMenuTree(node.children, entitledModules, roles)
      : undefined;
    const next: MenuNode = {
      id: node.id,
      title: node.title,
      module: node.module,
      roles: node.roles.slice(),
    };
    if (filteredChildren !== undefined) {
      next.children = filteredChildren;
    }
    result.push(next);
  }
  return result;
}

export function buildMenuTree(context: MenuContext): MenuNode[] {
  const entitledModules = new Set(context.entitledModules);
  const roles = new Set(context.roles);
  return filterMenuTree(MENU_CATALOG, entitledModules, roles);
}

export function handleGetMenu(rawContext: unknown): MenuHttpResponse {
  let context: MenuContext;
  try {
    context = validateMenuContext(rawContext);
  } catch (error) {
    if (error instanceof MenuValidationError) {
      return { code: error.code, message: error.message };
    }
    return { code: MenuErrorCode.INTERNAL_ERROR, message: 'unexpected error' };
  }
  return { code: 0, data: { menus: buildMenuTree(context) } };
}

export interface UpstreamContext {
  entitlement?: { modules?: unknown };
  whoami?: { roles?: unknown };
}

export function resolveContext(upstream: UpstreamContext): unknown {
  const modules = upstream.entitlement?.modules;
  const roles = upstream.whoami?.roles;
  return {
    entitledModules: isStringArray(modules) ? modules : [],
    roles: isStringArray(roles) ? roles : [],
  };
}

function sendJson(res: ServerResponse, status: number, payload: MenuHttpResponse): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', Buffer.byteLength(body));
  res.end(body);
}

export async function menuHttpHandler(
  req: IncomingMessage,
  res: ServerResponse,
  getUpstream: (req: IncomingMessage) => Promise<UpstreamContext>,
): Promise<void> {
  if (req.method !== 'GET') {
    sendJson(res, 405, {
      code: MenuErrorCode.METHOD_NOT_ALLOWED,
      message: 'method not allowed',
    });
    return;
  }
  let upstream: UpstreamContext;
  try {
    upstream = await getUpstream(req);
  } catch {
    sendJson(res, 502, {
      code: MenuErrorCode.UPSTREAM_FAILED,
      message: 'failed to load upstream context',
    });
    return;
  }
  const context = resolveContext(upstream);
  const result = handleGetMenu(context);
  if (result.code === 0) {
    sendJson(res, 200, result);
    return;
  }
  const status = result.code === MenuErrorCode.INVALID_CONTEXT ? 400 : 500;
  sendJson(res, status, result);
}
