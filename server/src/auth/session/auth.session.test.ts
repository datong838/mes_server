import { describe, expect, it } from 'vitest';
import {
  handleAuthSession,
  issueSessionToken,
  SESSION_TTL_MS,
  type AuthSessionRecord,
  type AuthSessionRepo,
  type SessionDeps,
} from './auth.session.handler.js';

const SECRET = 'test-secret';

class InMemoryRepo implements AuthSessionRepo {
  private readonly store = new Map<string, AuthSessionRecord>();

  async findById(sessionId: string): Promise<AuthSessionRecord | null> {
    const found = this.store.get(sessionId);
    return found ? { ...found } : null;
  }

  async insert(record: AuthSessionRecord): Promise<void> {
    if (this.store.has(record.sessionId)) {
      throw new Error(`duplicate session ${record.sessionId}`);
    }
    this.store.set(record.sessionId, { ...record });
  }

  async update(record: AuthSessionRecord): Promise<void> {
    if (!this.store.has(record.sessionId)) {
      throw new Error(`missing session ${record.sessionId}`);
    }
    this.store.set(record.sessionId, { ...record });
  }
}

interface Harness {
  deps: SessionDeps;
  repo: InMemoryRepo;
  setNow: (value: number) => void;
}

function createHarness(initialNow = 1_000_000): Harness {
  const repo = new InMemoryRepo();
  let current = initialNow;
  let counter = 0;
  const deps: SessionDeps = {
    repo,
    secret: SECRET,
    now: () => current,
    newSessionId: () => {
      counter += 1;
      return `session-${counter}`;
    },
  };
  return {
    deps,
    repo,
    setNow: (value: number) => {
      current = value;
    },
  };
}

async function seedSession(
  harness: Harness,
  sessionId: string,
  userId: string,
  expiresAt: number,
): Promise<string> {
  const record: AuthSessionRecord = {
    sessionId,
    userId,
    expiresAt,
    revokedAt: null,
    rotatedTo: null,
  };
  await harness.repo.insert(record);
  return issueSessionToken(SECRET, sessionId, expiresAt);
}

describe('auth.session handler', () => {
  it('verifies a valid token and returns 200 with session info', async () => {
    const harness = createHarness();
    const expiresAt = 1_000_000 + SESSION_TTL_MS;
    const token = await seedSession(harness, 'sess-valid', 'user-1', expiresAt);

    const response = await handleAuthSession(harness.deps, { action: 'verify', token });

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    if (response.body.ok) {
      expect(response.body.action).toBe('verify');
      expect(response.body.userId).toBe('user-1');
      expect(response.body.sessionId).toBe('sess-valid');
      expect(response.body.expiresAt).toBe(expiresAt);
      expect(response.body.token).toBeUndefined();
    }
  });

  it('rejects invalid input with 400 INVALID_INPUT', async () => {
    const harness = createHarness();

    const missingAction = await handleAuthSession(harness.deps, { token: 'abc' });
    expect(missingAction.status).toBe(400);
    expect(missingAction.body.ok).toBe(false);
    if (!missingAction.body.ok) {
      expect(missingAction.body.code).toBe('INVALID_INPUT');
    }

    const badToken = await handleAuthSession(harness.deps, { action: 'verify', token: 42 });
    expect(badToken.status).toBe(400);
    if (!badToken.body.ok) {
      expect(badToken.body.code).toBe('INVALID_INPUT');
    }

    const notObject = await handleAuthSession(harness.deps, null);
    expect(notObject.status).toBe(400);
    if (!notObject.body.ok) {
      expect(notObject.body.code).toBe('INVALID_INPUT');
    }
  });

  it('rejects an expired token with 401 TOKEN_EXPIRED', async () => {
    const harness = createHarness();
    const expiresAt = 1_000_000 + 1000;
    const token = await seedSession(harness, 'sess-expired', 'user-2', expiresAt);

    harness.setNow(expiresAt + 1);
    const response = await handleAuthSession(harness.deps, { action: 'verify', token });

    expect(response.status).toBe(401);
    expect(response.body.ok).toBe(false);
    if (!response.body.ok) {
      expect(response.body.code).toBe('TOKEN_EXPIRED');
    }
  });

  it('invalidates the old token after refresh and issues a new token', async () => {
    const harness = createHarness();
    const expiresAt = 1_000_000 + SESSION_TTL_MS;
    const oldToken = await seedSession(harness, 'sess-old', 'user-3', expiresAt);

    const refreshed = await handleAuthSession(harness.deps, { action: 'refresh', token: oldToken });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.ok).toBe(true);
    let newToken = '';
    if (refreshed.body.ok) {
      expect(refreshed.body.action).toBe('refresh');
      expect(refreshed.body.sessionId).toBe('session-1');
      expect(typeof refreshed.body.token).toBe('string');
      newToken = refreshed.body.token ?? '';
    }
    expect(newToken.length).toBeGreaterThan(0);

    const reuseOld = await handleAuthSession(harness.deps, { action: 'verify', token: oldToken });
    expect(reuseOld.status).toBe(401);
    if (!reuseOld.body.ok) {
      expect(reuseOld.body.code).toBe('TOKEN_REVOKED');
    }

    const useNew = await handleAuthSession(harness.deps, { action: 'verify', token: newToken });
    expect(useNew.status).toBe(200);
    if (useNew.body.ok) {
      expect(useNew.body.sessionId).toBe('session-1');
      expect(useNew.body.userId).toBe('user-3');
    }
  });

  it('makes the token immediately unusable after logout', async () => {
    const harness = createHarness();
    const expiresAt = 1_000_000 + SESSION_TTL_MS;
    const token = await seedSession(harness, 'sess-logout', 'user-4', expiresAt);

    const loggedOut = await handleAuthSession(harness.deps, { action: 'logout', token });
    expect(loggedOut.status).toBe(200);
    expect(loggedOut.body.ok).toBe(true);

    const afterLogout = await handleAuthSession(harness.deps, { action: 'verify', token });
    expect(afterLogout.status).toBe(401);
    if (!afterLogout.body.ok) {
      expect(afterLogout.body.code).toBe('TOKEN_REVOKED');
    }

    const refreshAfterLogout = await handleAuthSession(harness.deps, {
      action: 'refresh',
      token,
    });
    expect(refreshAfterLogout.status).toBe(401);
  });

  it('rejects a tampered token with 401 INVALID_TOKEN', async () => {
    const harness = createHarness();
    const expiresAt = 1_000_000 + SESSION_TTL_MS;
    const token = await seedSession(harness, 'sess-tamper', 'user-5', expiresAt);
    const tampered = `${token.slice(0, -2)}xx`;

    const response = await handleAuthSession(harness.deps, { action: 'verify', token: tampered });
    expect(response.status).toBe(401);
    if (!response.body.ok) {
      expect(response.body.code).toBe('INVALID_TOKEN');
    }
  });
});
