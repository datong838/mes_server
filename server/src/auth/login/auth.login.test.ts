import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  createLoginHttpHandler,
  defaultGenerateToken,
  hashPassword,
  hashToken,
  login,
  validateLoginRequest,
} from './auth.login.handler.js';
import type {
  AuthCredential,
  AuthSession,
  CredentialRepo,
  LoginDeps,
  SessionRepo,
} from './auth.login.handler.js';

const SALT = 'test-salt';
const PASSWORD = 'correct-horse';

function makeCredential(overrides: Partial<AuthCredential> = {}): AuthCredential {
  return {
    id: 'cred-1',
    tenantCode: 'tenant-a',
    username: 'alice',
    passwordHash: hashPassword(PASSWORD, SALT),
    passwordSalt: SALT,
    disabled: false,
    ...overrides,
  };
}

function makeDeps(credential: AuthCredential | null): {
  deps: LoginDeps;
  sessions: AuthSession[];
} {
  const sessions: AuthSession[] = [];
  const credentialRepo: CredentialRepo = {
    async findByTenantAndUsername(tenantCode: string, username: string) {
      if (credential == null) {
        return null;
      }
      if (credential.tenantCode === tenantCode && credential.username === username) {
        return credential;
      }
      return null;
    },
  };
  const sessionRepo: SessionRepo = {
    async insert(session: AuthSession) {
      sessions.push(session);
    },
  };
  const deps: LoginDeps = {
    credentialRepo,
    sessionRepo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    tokenTtlMs: 3600_000,
    generateToken: () => 'fixed-token-value',
  };
  return { deps, sessions };
}

describe('validateLoginRequest', () => {
  it('accepts a well-formed payload', () => {
    const result = validateLoginRequest({
      username: 'alice',
      password: 'pw',
      tenantCode: 'tenant-a',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.username).toBe('alice');
      expect(result.value.tenantCode).toBe('tenant-a');
    }
  });

  it('rejects non-object and missing fields', () => {
    expect(validateLoginRequest(null).ok).toBe(false);
    expect(validateLoginRequest('nope').ok).toBe(false);
    expect(validateLoginRequest({ username: 'alice' }).ok).toBe(false);
    expect(validateLoginRequest({ username: '', password: 'x', tenantCode: 't' }).ok).toBe(false);
  });
});

describe('login', () => {
  it('returns 200 with token on correct password', async () => {
    const { deps, sessions } = makeDeps(makeCredential());
    const result = await login(
      { username: 'alice', password: PASSWORD, tenantCode: 'tenant-a' },
      deps,
    );
    expect(result.status).toBe(200);
    expect(result.body['ok']).toBe(true);
    const data = result.body['data'] as { token: string; expiresAt: string };
    expect(data.token).toBe('fixed-token-value');
    expect(data.expiresAt).toBe('2024-01-01T01:00:00.000Z');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.tokenHash).toBe(hashToken('fixed-token-value'));
  });

  it('returns 401 on wrong password', async () => {
    const { deps, sessions } = makeDeps(makeCredential());
    const result = await login(
      { username: 'alice', password: 'wrong-password', tenantCode: 'tenant-a' },
      deps,
    );
    expect(result.status).toBe(401);
    expect(result.body['ok']).toBe(false);
    expect(sessions).toHaveLength(0);
  });

  it('returns 400 on invalid input', async () => {
    const { deps } = makeDeps(makeCredential());
    const result = await login({ username: 'alice' }, deps);
    expect(result.status).toBe(400);
    const error = result.body['error'] as { code: string };
    expect(error.code).toBe('INVALID_INPUT');
  });

  it('is idempotent-safe: repeated identical submissions each create a session but never leak password', async () => {
    const { deps, sessions } = makeDeps(makeCredential());
    const payload = { username: 'alice', password: PASSWORD, tenantCode: 'tenant-a' };
    const first = await login(payload, deps);
    const second = await login(payload, deps);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(sessions).toHaveLength(2);
    expect(JSON.stringify(first.body)).not.toContain(PASSWORD);
  });
});

describe('createLoginHttpHandler', () => {
  it('serves 200 over real HTTP for correct password', async () => {
    const { deps } = makeDeps(makeCredential());
    const server = createServer(createLoginHttpHandler(deps));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}/auth/login`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: PASSWORD, tenantCode: 'tenant-a' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; data: { token: string } };
      expect(body.ok).toBe(true);
      expect(body.data.token).toBe('fixed-token-value');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('serves 401 over real HTTP for wrong password', async () => {
    const { deps } = makeDeps(makeCredential());
    const server = createServer(createLoginHttpHandler(deps));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}/auth/login`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'nope', tenantCode: 'tenant-a' }),
      });
      expect(res.status).toBe(401);
      const body = (await res.json()) as { ok: boolean };
      expect(body.ok).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects malformed JSON with 400', async () => {
    const { deps } = makeDeps(makeCredential());
    const server = createServer(createLoginHttpHandler(deps));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}/auth/login`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-json',
      });
      expect(res.status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('token helpers', () => {
  it('defaultGenerateToken returns distinct hex tokens', () => {
    const a = defaultGenerateToken();
    const b = defaultGenerateToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it('hashToken is deterministic', () => {
    expect(hashToken('abc')).toBe(hashToken('abc'));
    expect(hashToken('abc')).not.toBe(hashToken('abd'));
  });
});
