import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface LoginRequest {
  username: string;
  password: string;
  tenantCode: string;
}

export interface LoginResponse {
  token: string;
  expiresAt: string;
}

export interface AuthCredential {
  id: string;
  tenantCode: string;
  username: string;
  passwordHash: string;
  passwordSalt: string;
  disabled: boolean;
}

export interface AuthSession {
  id: string;
  credentialId: string;
  tenantCode: string;
  tokenHash: string;
  expiresAt: Date;
  createdAt: Date;
}

export interface CredentialRepo {
  findByTenantAndUsername(tenantCode: string, username: string): Promise<AuthCredential | null>;
}

export interface SessionRepo {
  insert(session: AuthSession): Promise<void>;
}

export interface LoginDeps {
  credentialRepo: CredentialRepo;
  sessionRepo: SessionRepo;
  now?: () => Date;
  tokenTtlMs?: number;
  generateToken?: () => string;
}

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_CREDENTIALS'
  | 'ACCOUNT_DISABLED'
  | 'INTERNAL_ERROR';

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

const DEFAULT_TOKEN_TTL_MS = 60 * 60 * 1000;
const SCRYPT_KEY_LENGTH = 64;

export function validateLoginRequest(
  input: unknown,
): { ok: true; value: LoginRequest } | { ok: false; message: string } {
  if (input == null || typeof input !== 'object') {
    return { ok: false, message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  const username = raw['username'];
  const password = raw['password'];
  const tenantCode = raw['tenantCode'];
  if (typeof username !== 'string' || username.trim().length === 0) {
    return { ok: false, message: 'username is required' };
  }
  if (typeof password !== 'string' || password.length === 0) {
    return { ok: false, message: 'password is required' };
  }
  if (typeof tenantCode !== 'string' || tenantCode.trim().length === 0) {
    return { ok: false, message: 'tenantCode is required' };
  }
  return {
    ok: true,
    value: {
      username: username.trim(),
      password,
      tenantCode: tenantCode.trim(),
    },
  };
}

export function hashPassword(password: string, salt: string): string {
  const derived = scryptSync(password, salt, SCRYPT_KEY_LENGTH);
  return derived.toString('hex');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function defaultGenerateToken(): string {
  return randomBytes(32).toString('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length || bufA.length === 0) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function errorResult(status: number, code: ErrorCode, message: string): HandlerResult {
  return { status, body: { ok: false, error: { code, message } } };
}

export async function login(input: unknown, deps: LoginDeps): Promise<HandlerResult> {
  const validated = validateLoginRequest(input);
  if (!validated.ok) {
    return errorResult(400, 'INVALID_INPUT', validated.message);
  }
  const request = validated.value;

  const now = deps.now ?? (() => new Date());
  const tokenTtlMs = deps.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
  const generateToken = deps.generateToken ?? defaultGenerateToken;

  try {
    const credential = await deps.credentialRepo.findByTenantAndUsername(
      request.tenantCode,
      request.username,
    );
    if (credential == null) {
      return errorResult(401, 'INVALID_CREDENTIALS', 'invalid username or password');
    }
    if (credential.disabled) {
      return errorResult(403, 'ACCOUNT_DISABLED', 'account is disabled');
    }

    const expectedHash = hashPassword(request.password, credential.passwordSalt);
    if (!safeEqualHex(expectedHash, credential.passwordHash)) {
      return errorResult(401, 'INVALID_CREDENTIALS', 'invalid username or password');
    }

    const token = generateToken();
    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + tokenTtlMs);
    const session: AuthSession = {
      id: `sess_${hashToken(token).slice(0, 24)}`,
      credentialId: credential.id,
      tenantCode: credential.tenantCode,
      tokenHash: hashToken(token),
      expiresAt,
      createdAt,
    };
    await deps.sessionRepo.insert(session);

    const response: LoginResponse = {
      token,
      expiresAt: expiresAt.toISOString(),
    };
    return {
      status: 200,
      body: { ok: true, data: response },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return errorResult(500, 'INTERNAL_ERROR', message);
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err: Error) => {
      reject(err);
    });
  });
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', Buffer.byteLength(payload).toString());
  res.end(payload);
}

export function createLoginHttpHandler(
  deps: LoginDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') {
      sendJson(res, 405, {
        ok: false,
        error: { code: 'METHOD_NOT_ALLOWED', message: 'use POST' },
      });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'failed to read body';
      sendJson(res, 400, { ok: false, error: { code: 'INVALID_INPUT', message } });
      return;
    }
    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw);
    } catch {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'INVALID_INPUT', message: 'body must be valid JSON' },
      });
      return;
    }
    const result = await login(parsed, deps);
    sendJson(res, result.status, result.body);
  };
}
