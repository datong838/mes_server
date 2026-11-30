import { describe, it, expect, beforeEach } from 'vitest';
import {
  revokeAuthorizedHandler,
  validateRequest,
  type AuthorizationRecord,
  type RevokeAuthorizedRepo,
  type RevokeAuthorizedResponse,
  type Clock,
} from './sourceIdentity.revokeAuthorized.handler.js';

class InMemoryRepo implements RevokeAuthorizedRepo {
  private auths = new Map<string, AuthorizationRecord>();
  private idempotency = new Map<string, RevokeAuthorizedResponse>();

  seed(record: AuthorizationRecord): void {
    this.auths.set(`${record.sourceIdentityId}::${record.authorizationId}`, { ...record });
  }

  async findAuthorization(
    sourceIdentityId: string,
    authorizationId: string,
  ): Promise<AuthorizationRecord | null> {
    const found = this.auths.get(`${sourceIdentityId}::${authorizationId}`);
    return found ? { ...found } : null;
  }

  async markRevoked(
    sourceIdentityId: string,
    authorizationId: string,
    revokedAt: string,
    operatorId: string,
    _reason: string | null,
  ): Promise<AuthorizationRecord> {
    const key = `${sourceIdentityId}::${authorizationId}`;
    const current = this.auths.get(key);
    if (!current) {
      throw new Error('authorization disappeared during revoke');
    }
    const updated: AuthorizationRecord = {
      ...current,
      status: 'REVOKED',
      revokedAt,
      operatorId,
    };
    this.auths.set(key, updated);
    return { ...updated };
  }

  async findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<RevokeAuthorizedResponse | null> {
    const found = this.idempotency.get(idempotencyKey);
    return found ? { ...found } : null;
  }

  async saveIdempotencyKey(
    idempotencyKey: string,
    response: RevokeAuthorizedResponse,
  ): Promise<void> {
    this.idempotency.set(idempotencyKey, { ...response });
  }
}

const fixedClock: Clock = {
  now: () => new Date('2024-05-01T10:00:00.000Z'),
};

const activeRecord: AuthorizationRecord = {
  sourceIdentityId: 'si_001',
  authorizationId: 'auth_001',
  status: 'ACTIVE',
  revokedAt: null,
  operatorId: null,
};

const validInput = {
  sourceIdentityId: 'si_001',
  authorizationId: 'auth_001',
  operatorId: 'op_001',
  reason: 'user requested',
  idempotencyKey: 'idem-001',
};

describe('sourceIdentity.revokeAuthorized', () => {
  let repo: InMemoryRepo;

  beforeEach(() => {
    repo = new InMemoryRepo();
    repo.seed(activeRecord);
  });

  it('revokes an active authorization (happy path)', async () => {
    const out = await revokeAuthorizedHandler(validInput, { repo, clock: fixedClock });
    expect(out.status).toBe(200);
    expect(out.body.ok).toBe(true);
    const data = out.body.data as RevokeAuthorizedResponse;
    expect(data.status).toBe('REVOKED');
    expect(data.revokedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(data.operatorId).toBe('op_001');
    expect(data.idempotentReplay).toBe(false);

    const stored = await repo.findAuthorization('si_001', 'auth_001');
    expect(stored?.status).toBe('REVOKED');
  });

  it('rejects invalid input with INVALID_ARGUMENT', async () => {
    const out = await revokeAuthorizedHandler(
      { sourceIdentityId: '', authorizationId: 'auth_001', operatorId: 'op_001' },
      { repo, clock: fixedClock },
    );
    expect(out.status).toBe(400);
    expect(out.body.ok).toBe(false);
    const error = out.body.error as { code: string };
    expect(error.code).toBe('INVALID_ARGUMENT');

    const missing = validateRequest(null);
    expect(missing.ok).toBe(false);

    const badReason = validateRequest({ ...validInput, reason: 42 });
    expect(badReason.ok).toBe(false);
  });

  it('is idempotent on repeated submission with same idempotencyKey', async () => {
    const first = await revokeAuthorizedHandler(validInput, { repo, clock: fixedClock });
    expect(first.status).toBe(200);
    const firstData = first.body.data as RevokeAuthorizedResponse;
    expect(firstData.idempotentReplay).toBe(false);

    const second = await revokeAuthorizedHandler(validInput, { repo, clock: fixedClock });
    expect(second.status).toBe(200);
    const secondData = second.body.data as RevokeAuthorizedResponse;
    expect(secondData.idempotentReplay).toBe(true);
    expect(secondData.revokedAt).toBe(firstData.revokedAt);
  });

  it('returns NOT_FOUND for unknown authorization', async () => {
    const out = await revokeAuthorizedHandler(
      { ...validInput, authorizationId: 'auth_missing', idempotencyKey: 'idem-x' },
      { repo, clock: fixedClock },
    );
    expect(out.status).toBe(404);
    const error = out.body.error as { code: string };
    expect(error.code).toBe('NOT_FOUND');
  });

  it('rejects idempotencyKey reuse for a different authorization', async () => {
    repo.seed({ ...activeRecord, authorizationId: 'auth_002' });
    const first = await revokeAuthorizedHandler(validInput, { repo, clock: fixedClock });
    expect(first.status).toBe(200);

    const conflict = await revokeAuthorizedHandler(
      { ...validInput, authorizationId: 'auth_002' },
      { repo, clock: fixedClock },
    );
    expect(conflict.status).toBe(409);
    const error = conflict.body.error as { code: string };
    expect(error.code).toBe('CONFLICT');
  });
});
