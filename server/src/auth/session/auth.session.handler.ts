import { createHmac, timingSafeEqual } from 'node:crypto';
import { randomUUID } from 'node:crypto';

export interface AuthSessionRecord {
  sessionId: string;
  userId: string;
  expiresAt: number;
  revokedAt: number | null;
  /** 刷新后指向新 sessionId，旧 token 立即失效 */
  rotatedTo: string | null;
}

export interface AuthSessionRepo {
  findById(sessionId: string): Promise<AuthSessionRecord | null>;
  insert(record: AuthSessionRecord): Promise<void>;
  update(record: AuthSessionRecord): Promise<void>;
}

export interface SessionDeps {
  repo: AuthSessionRepo;
  secret: string;
  /** 可注入时钟，便于测试过期 */
  now?: () => number;
  /** 新 sessionId 生成器 */
  newSessionId?: () => string;
}

export type SessionAction = 'verify' | 'refresh' | 'logout';

export interface SessionRequest {
  action: SessionAction;
  token?: unknown;
}

export interface SessionSuccess {
  status: 200;
  body: {
    ok: true;
    action: SessionAction;
    userId: string;
    sessionId: string;
    expiresAt: number;
    /** 仅 refresh 返回新 token */
    token?: string;
  };
}

export interface SessionFailure {
  status: 400 | 401;
  body: {
    ok: false;
    code: 'INVALID_INPUT' | 'INVALID_TOKEN' | 'TOKEN_EXPIRED' | 'TOKEN_REVOKED';
    message: string;
  };
}

export type SessionResponse = SessionSuccess | SessionFailure;

export const SESSION_TTL_MS = 1000 * 60 * 60 * 24;
export const SESSION_TTL = SESSION_TTL_MS;

const TOKEN_VERSION = 'v1';

function base64UrlEncode(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url');
}

function base64UrlDecode(input: string): string | null {
  try {
    return Buffer.from(input, 'base64url').toString('utf8');
  } catch {
    return null;
  }
}

function signPayload(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * 签发会话 token：`v1.<base64url(sessionId)>.<base64url(expiresAt)>.<hmac>`
 */
export function issueSessionToken(secret: string, sessionId: string, expiresAt: number): string {
  const payload = `${TOKEN_VERSION}.${base64UrlEncode(sessionId)}.${base64UrlEncode(String(expiresAt))}`;
  const signature = signPayload(secret, payload);
  return `${payload}.${signature}`;
}

interface ParsedToken {
  sessionId: string;
  expiresAt: number;
}

function parseToken(secret: string, token: string): ParsedToken | null {
  const parts = token.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const [version, encodedSessionId, encodedExpiresAt, signature] = parts;
  if (version !== TOKEN_VERSION) {
    return null;
  }
  const payload = `${version}.${encodedSessionId}.${encodedExpiresAt}`;
  const expected = signPayload(secret, payload);
  if (!safeEqual(signature, expected)) {
    return null;
  }
  const sessionId = base64UrlDecode(encodedSessionId);
  const expiresAtRaw = base64UrlDecode(encodedExpiresAt);
  if (sessionId === null || expiresAtRaw === null) {
    return null;
  }
  const expiresAt = Number(expiresAtRaw);
  if (!Number.isFinite(expiresAt)) {
    return null;
  }
  return { sessionId, expiresAt };
}

function failure(
  status: 400 | 401,
  code: SessionFailure['body']['code'],
  message: string,
): SessionFailure {
  return { status, body: { ok: false, code, message } };
}

function isSessionAction(value: unknown): value is SessionAction {
  return value === 'verify' || value === 'refresh' || value === 'logout';
}

interface ValidatedRequest {
  action: SessionAction;
  token: string;
}

function validateRequest(rawRequest: unknown): ValidatedRequest | SessionFailure {
  if (rawRequest === null || typeof rawRequest !== 'object') {
    return failure(400, 'INVALID_INPUT', 'request body must be an object');
  }
  const candidate = rawRequest as { action?: unknown; token?: unknown };
  if (!isSessionAction(candidate.action)) {
    return failure(400, 'INVALID_INPUT', 'action must be one of verify|refresh|logout');
  }
  if (typeof candidate.token !== 'string' || candidate.token.length === 0) {
    return failure(400, 'INVALID_INPUT', 'token must be a non-empty string');
  }
  return { action: candidate.action, token: candidate.token };
}

function isFailure(value: ValidatedRequest | SessionFailure): value is SessionFailure {
  return (value as { body?: unknown }).body !== undefined;
}

export async function handleAuthSession(
  deps: SessionDeps,
  rawRequest: unknown,
): Promise<SessionResponse> {
  const validated = validateRequest(rawRequest);
  if (isFailure(validated)) {
    return validated;
  }

  const { action, token } = validated;
  const now = deps.now ?? Date.now;
  const newSessionId = deps.newSessionId ?? randomUUID;

  const parsed = parseToken(deps.secret, token);
  if (parsed === null) {
    return failure(401, 'INVALID_TOKEN', 'token signature or format is invalid');
  }

  const record = await deps.repo.findById(parsed.sessionId);
  if (record === null) {
    return failure(401, 'INVALID_TOKEN', 'session not found');
  }

  if (record.revokedAt !== null || record.rotatedTo !== null) {
    return failure(401, 'TOKEN_REVOKED', 'session has been revoked or rotated');
  }

  const currentTime = now();
  if (record.expiresAt <= currentTime || parsed.expiresAt !== record.expiresAt) {
    return failure(401, 'TOKEN_EXPIRED', 'session has expired');
  }

  if (action === 'verify') {
    return {
      status: 200,
      body: {
        ok: true,
        action,
        userId: record.userId,
        sessionId: record.sessionId,
        expiresAt: record.expiresAt,
      },
    };
  }

  if (action === 'logout') {
    const revoked: AuthSessionRecord = {
      ...record,
      revokedAt: currentTime,
    };
    await deps.repo.update(revoked);
    return {
      status: 200,
      body: {
        ok: true,
        action,
        userId: record.userId,
        sessionId: record.sessionId,
        expiresAt: record.expiresAt,
      },
    };
  }

  // action === 'refresh'
  const nextSessionId = newSessionId();
  const nextExpiresAt = currentTime + SESSION_TTL_MS;
  const nextRecord: AuthSessionRecord = {
    sessionId: nextSessionId,
    userId: record.userId,
    expiresAt: nextExpiresAt,
    revokedAt: null,
    rotatedTo: null,
  };
  const rotatedOld: AuthSessionRecord = {
    ...record,
    rotatedTo: nextSessionId,
  };
  await deps.repo.insert(nextRecord);
  await deps.repo.update(rotatedOld);

  return {
    status: 200,
    body: {
      ok: true,
      action,
      userId: nextRecord.userId,
      sessionId: nextRecord.sessionId,
      expiresAt: nextRecord.expiresAt,
      token: issueSessionToken(deps.secret, nextRecord.sessionId, nextRecord.expiresAt),
    },
  };
}
