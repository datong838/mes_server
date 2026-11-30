import type { IncomingHttpHeaders } from 'node:http';

export interface SessionInfo {
  actorId: string;
  tenantId: string;
  roles: string[];
}

export interface SessionResolver {
  /** 解析 token，成功返回会话信息，失败返回 null。 */
  resolve(token: string): Promise<SessionInfo | null>;
}

export interface EntitlementProvider {
  /** 返回该 actor 在租户下已授权的 module 列表。 */
  listModules(actorId: string, tenantId: string): Promise<string[]>;
}

export interface WhoamiResponse {
  actorId: string;
  tenantId: string;
  roles: string[];
  modules: string[];
}

export type ErrorCode =
  | 'UNAUTHORIZED'
  | 'INVALID_TOKEN'
  | 'INTERNAL_ERROR';

export interface ErrorBody {
  error: { code: ErrorCode; message: string };
}

export interface WhoamiDeps {
  sessionResolver: SessionResolver;
  entitlementProvider: EntitlementProvider;
}

export interface HandlerResult<T> {
  status: number;
  body: T | ErrorBody;
}

export function extractBearerToken(header: string | undefined): string | null {
  if (header == null) {
    return null;
  }
  const trimmed = header.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 2) {
    return null;
  }
  const scheme = parts[0];
  const token = parts[1];
  if (scheme === undefined || token === undefined) {
    return null;
  }
  if (scheme.toLowerCase() !== 'bearer') {
    return null;
  }
  if (token.length === 0) {
    return null;
  }
  return token;
}

export class WhoamiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, message: string, status: number) {
    super(message);
    this.name = 'WhoamiError';
    this.code = code;
    this.status = status;
  }
}

export class WhoamiService {
  private readonly deps: WhoamiDeps;

  constructor(deps: WhoamiDeps) {
    this.deps = deps;
  }

  async whoami(token: string): Promise<WhoamiResponse> {
    if (typeof token !== 'string' || token.length === 0) {
      throw new WhoamiError('UNAUTHORIZED', 'missing bearer token', 401);
    }

    let session: SessionInfo | null;
    try {
      session = await this.deps.sessionResolver.resolve(token);
    } catch (err) {
      throw new WhoamiError(
        'INTERNAL_ERROR',
        err instanceof Error ? err.message : 'session resolve failed',
        500,
      );
    }

    if (session == null) {
      throw new WhoamiError('INVALID_TOKEN', 'invalid or expired token', 401);
    }

    if (
      typeof session.actorId !== 'string' ||
      session.actorId.length === 0 ||
      typeof session.tenantId !== 'string' ||
      session.tenantId.length === 0
    ) {
      throw new WhoamiError('INTERNAL_ERROR', 'malformed session info', 500);
    }

    const roles = Array.isArray(session.roles)
      ? session.roles.filter((r): r is string => typeof r === 'string')
      : [];

    let modules: string[];
    try {
      const listed = await this.deps.entitlementProvider.listModules(
        session.actorId,
        session.tenantId,
      );
      modules = Array.isArray(listed)
        ? listed.filter((m): m is string => typeof m === 'string')
        : [];
    } catch (err) {
      throw new WhoamiError(
        'INTERNAL_ERROR',
        err instanceof Error ? err.message : 'entitlement lookup failed',
        500,
      );
    }

    return {
      actorId: session.actorId,
      tenantId: session.tenantId,
      roles,
      modules,
    };
  }
}

export interface WhoamiRequest {
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>;
}

function readAuthorizationHeader(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>,
): string | undefined {
  const raw = headers['authorization'] ?? headers['Authorization'];
  if (raw == null) {
    return undefined;
  }
  if (Array.isArray(raw)) {
    return raw.length > 0 ? raw[0] : undefined;
  }
  return raw;
}

export function createWhoamiHandler(deps: WhoamiDeps) {
  const service = new WhoamiService(deps);

  return async function handleWhoami(
    req: WhoamiRequest,
  ): Promise<HandlerResult<WhoamiResponse>> {
    if (req == null || typeof req !== 'object' || req.headers == null) {
      return {
        status: 400,
        body: { error: { code: 'UNAUTHORIZED', message: 'missing headers' } },
      };
    }

    const authHeader = readAuthorizationHeader(req.headers);
    const token = extractBearerToken(authHeader);

    if (token == null) {
      return {
        status: 401,
        body: {
          error: { code: 'UNAUTHORIZED', message: 'missing bearer token' },
        },
      };
    }

    try {
      const result = await service.whoami(token);
      return { status: 200, body: result };
    } catch (err) {
      if (err instanceof WhoamiError) {
        return {
          status: err.status,
          body: { error: { code: err.code, message: err.message } },
        };
      }
      return {
        status: 500,
        body: {
          error: {
            code: 'INTERNAL_ERROR',
            message: err instanceof Error ? err.message : 'unknown error',
          },
        },
      };
    }
  };
}
