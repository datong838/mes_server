import { describe, it, expect } from 'vitest';
import {
  createWhoamiHandler,
  extractBearerToken,
  WhoamiService,
  WhoamiError,
} from './auth.whoami.handler.js';
import type {
  SessionInfo,
  SessionResolver,
  EntitlementProvider,
  WhoamiDeps,
  WhoamiResponse,
  ErrorBody,
} from './auth.whoami.handler.js';

function makeDeps(overrides?: {
  session?: SessionInfo | null;
  modules?: string[];
}): WhoamiDeps {
  const session: SessionInfo | null =
    overrides && 'session' in overrides
      ? (overrides.session ?? null)
      : { actorId: 'actor-1', tenantId: 'tenant-1', roles: ['admin', 'user'] };
  const modules: string[] = overrides?.modules ?? ['mes.core', 'mes.report'];

  const sessionResolver: SessionResolver = {
    async resolve(token: string): Promise<SessionInfo | null> {
      if (token === 'good-token') {
        return session;
      }
      return null;
    },
  };

  const entitlementProvider: EntitlementProvider = {
    async listModules(actorId: string, tenantId: string): Promise<string[]> {
      if (actorId === 'actor-1' && tenantId === 'tenant-1') {
        return modules;
      }
      return [];
    },
  };

  return { sessionResolver, entitlementProvider };
}

function isErrorBody(body: WhoamiResponse | ErrorBody): body is ErrorBody {
  return typeof body === 'object' && body !== null && 'error' in body;
}

describe('extractBearerToken', () => {
  it('extracts token from a valid Bearer header', () => {
    expect(extractBearerToken('Bearer abc123')).toBe('abc123');
    expect(extractBearerToken('bearer xyz')).toBe('xyz');
  });

  it('returns null for malformed or missing headers', () => {
    expect(extractBearerToken(undefined)).toBeNull();
    expect(extractBearerToken('')).toBeNull();
    expect(extractBearerToken('Basic abc')).toBeNull();
    expect(extractBearerToken('Bearer')).toBeNull();
    expect(extractBearerToken('Bearer a b')).toBeNull();
  });
});

describe('auth.whoami handler', () => {
  it('returns actor/tenant/roles/modules for a valid token', async () => {
    const handler = createWhoamiHandler(makeDeps());
    const res = await handler({ headers: { authorization: 'Bearer good-token' } });

    expect(res.status).toBe(200);
    expect(isErrorBody(res.body)).toBe(false);
    if (!isErrorBody(res.body)) {
      expect(res.body.actorId).toBe('actor-1');
      expect(res.body.tenantId).toBe('tenant-1');
      expect(res.body.roles).toEqual(['admin', 'user']);
      expect(res.body.modules).toEqual(['mes.core', 'mes.report']);
    }
  });

  it('returns 401 when no token is provided', async () => {
    const handler = createWhoamiHandler(makeDeps());
    const res = await handler({ headers: {} });

    expect(res.status).toBe(401);
    expect(isErrorBody(res.body)).toBe(true);
    if (isErrorBody(res.body)) {
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    }
  });

  it('returns 401 for an invalid token', async () => {
    const handler = createWhoamiHandler(makeDeps());
    const res = await handler({ headers: { authorization: 'Bearer bad-token' } });

    expect(res.status).toBe(401);
    expect(isErrorBody(res.body)).toBe(true);
    if (isErrorBody(res.body)) {
      expect(res.body.error.code).toBe('INVALID_TOKEN');
    }
  });

  it('is idempotent across repeated calls with the same token', async () => {
    const handler = createWhoamiHandler(makeDeps());
    const first = await handler({ headers: { authorization: 'Bearer good-token' } });
    const second = await handler({ headers: { authorization: 'Bearer good-token' } });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
  });
});

describe('WhoamiService', () => {
  it('throws WhoamiError with 401 for empty token', async () => {
    const service = new WhoamiService(makeDeps());
    await expect(service.whoami('')).rejects.toBeInstanceOf(WhoamiError);
  });

  it('returns empty modules when entitlement provider yields none', async () => {
    const service = new WhoamiService(makeDeps({ modules: [] }));
    const result = await service.whoami('good-token');
    expect(result.modules).toEqual([]);
    expect(result.actorId).toBe('actor-1');
  });
});
