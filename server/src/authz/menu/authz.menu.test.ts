import { describe, expect, it } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  MENU_CATALOG,
  MenuErrorCode,
  MenuValidationError,
  buildMenuTree,
  filterMenuTree,
  handleGetMenu,
  menuHttpHandler,
  resolveContext,
  validateMenuContext,
} from './authz.menu.handler.js';
import type { MenuContext, MenuHttpResponse, MenuNode, UpstreamContext } from './authz.menu.handler.js';

function collectIds(nodes: readonly MenuNode[]): string[] {
  const ids: string[] = [];
  for (const node of nodes) {
    ids.push(node.id);
    if (node.children) {
      ids.push(...collectIds(node.children));
    }
  }
  return ids;
}

function createMockResponse(): {
  res: ServerResponse;
  status: () => number;
  body: () => string;
} {
  let statusCode = 0;
  let payload = '';
  const res = {
    statusCode: 0,
    setHeader(): void {
      /* noop */
    },
    end(chunk?: unknown): void {
      if (typeof chunk === 'string') {
        payload = chunk;
      } else if (chunk != null) {
        payload = String(chunk);
      }
      statusCode = res.statusCode;
    },
  } as unknown as ServerResponse;
  return {
    res,
    status: () => statusCode,
    body: () => payload,
  };
}

function createMockRequest(method: string): IncomingMessage {
  return { method } as unknown as IncomingMessage;
}

function parseResponse(raw: string): MenuHttpResponse {
  return JSON.parse(raw) as MenuHttpResponse;
}

describe('authz.menu handler', () => {
  it('filters menu tree by entitled modules and roles (normal path)', () => {
    const context: MenuContext = {
      entitledModules: ['core', 'authz', 'mes'],
      roles: ['operator'],
    };
    const menus = buildMenuTree(context);
    const ids = collectIds(menus);

    expect(ids).toContain('dashboard');
    expect(ids).toContain('mes');
    expect(ids).toContain('mes.orders');
    // authz 节点需要 admin/security 角色，operator 不可见
    expect(ids).not.toContain('authz');
    // report module 未开通
    expect(ids).not.toContain('mes.reports');
    // settings module 未开通
    expect(ids).not.toContain('settings');

    const response = handleGetMenu(context);
    expect(response.code).toBe(0);
    if (response.code === 0) {
      expect(collectIds(response.data.menus)).toEqual(ids);
    }
  });

  it('drops nodes whose module is not entitled even for admin', () => {
    const context: MenuContext = {
      entitledModules: ['core', 'authz'],
      roles: ['admin'],
    };
    const menus = buildMenuTree(context);
    const ids = collectIds(menus);

    expect(ids).toContain('authz');
    expect(ids).toContain('authz.users');
    expect(ids).toContain('authz.roles');
    // entitlement module 未开通
    expect(ids).not.toContain('authz.entitlement');
    expect(ids).not.toContain('mes');
    expect(ids).not.toContain('settings');
  });

  it('rejects invalid context with error code (invalid params)', () => {
    expect(() => validateMenuContext(null)).toThrow(MenuValidationError);
    expect(() => validateMenuContext({ entitledModules: 'core', roles: [] })).toThrow(
      MenuValidationError,
    );
    expect(() => validateMenuContext({ entitledModules: [], roles: [1] })).toThrow(
      MenuValidationError,
    );

    const response = handleGetMenu({ entitledModules: [], roles: 'admin' });
    expect(response.code).toBe(MenuErrorCode.INVALID_CONTEXT);
    if (response.code !== 0) {
      expect(typeof response.message).toBe('string');
    }
  });

  it('is idempotent for repeated identical requests', () => {
    const context: MenuContext = {
      entitledModules: ['core', 'mes'],
      roles: ['admin', 'operator'],
    };
    const first = handleGetMenu(context);
    const second = handleGetMenu(context);
    expect(second).toEqual(first);

    const filtered = filterMenuTree(
      MENU_CATALOG,
      new Set(context.entitledModules),
      new Set(context.roles),
    );
    expect(filtered).toEqual(buildMenuTree(context));
  });

  it('resolves upstream context and serves GET via http handler', async () => {
    const upstream: UpstreamContext = {
      entitlement: { modules: ['core', 'mes'] },
      whoami: { roles: ['operator'] },
    };
    expect(resolveContext(upstream)).toEqual({
      entitledModules: ['core', 'mes'],
      roles: ['operator'],
    });

    const mock = createMockResponse();
    await menuHttpHandler(createMockRequest('GET'), mock.res, async () => upstream);
    expect(mock.status()).toBe(200);
    const parsed = parseResponse(mock.body());
    expect(parsed.code).toBe(0);
    if (parsed.code === 0) {
      const ids = collectIds(parsed.data.menus);
      expect(ids).toContain('mes');
      expect(ids).not.toContain('settings');
    }
  });

  it('rejects non-GET method and upstream failure', async () => {
    const methodMock = createMockResponse();
    await menuHttpHandler(createMockRequest('POST'), methodMock.res, async () => ({}));
    expect(methodMock.status()).toBe(405);
    expect(parseResponse(methodMock.body()).code).toBe(MenuErrorCode.METHOD_NOT_ALLOWED);

    const failMock = createMockResponse();
    await menuHttpHandler(createMockRequest('GET'), failMock.res, async () => {
      throw new Error('boom');
    });
    expect(failMock.status()).toBe(502);
    expect(parseResponse(failMock.body()).code).toBe(MenuErrorCode.UPSTREAM_FAILED);
  });
});
