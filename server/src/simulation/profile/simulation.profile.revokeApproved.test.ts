import { describe, expect, it } from 'vitest';
import {
  RevokeApprovedService,
  revokeApprovedHandler,
  apiId,
  type Clock,
  type HandlerDeps,
  type IdempotencyStore,
  type ProfileApprovalRecord,
  type ProfileApprovalRepo,
  type RevokeApprovedResponse,
} from './simulation.profile.revokeApproved.handler.js';

function makeRepo(initial: ProfileApprovalRecord | null): ProfileApprovalRepo & {
  saved: ProfileApprovalRecord[];
} {
  const saved: ProfileApprovalRecord[] = [];
  let current = initial;
  return {
    saved,
    async findById(profileId: string, approvalId: string): Promise<ProfileApprovalRecord | null> {
      if (current == null) return null;
      if (current.profileId === profileId && current.approvalId === approvalId) {
        return { ...current };
      }
      return null;
    },
    async saveRevoked(record: ProfileApprovalRecord): Promise<void> {
      current = { ...record };
      saved.push({ ...record });
    },
  };
}

function makeIdempotency(): IdempotencyStore & { store: Map<string, RevokeApprovedResponse> } {
  const store = new Map<string, RevokeApprovedResponse>();
  return {
    store,
    async get(key: string): Promise<RevokeApprovedResponse | null> {
      return store.get(key) ?? null;
    },
    async put(key: string, value: RevokeApprovedResponse): Promise<void> {
      store.set(key, value);
    },
  };
}

function makeClock(iso: string): Clock {
  return { now: () => new Date(iso) };
}

function makeDeps(initial: ProfileApprovalRecord | null): HandlerDeps & {
  repo: ReturnType<typeof makeRepo>;
  idempotency: ReturnType<typeof makeIdempotency>;
} {
  return {
    repo: makeRepo(initial),
    idempotency: makeIdempotency(),
    clock: makeClock('2024-05-01T10:00:00.000Z'),
  };
}

const approvedRecord: ProfileApprovalRecord = {
  profileId: 'prof-1',
  approvalId: 'appr-1',
  status: 'APPROVED',
  approvedBy: 'user-a',
  approvedAt: '2024-04-01T00:00:00.000Z',
};

const validInput = {
  profileId: 'prof-1',
  approvalId: 'appr-1',
  reason: 'compliance issue',
  operatorId: 'user-b',
  idempotencyKey: 'idem-1',
};

describe('simulation.profile.revokeApproved', () => {
  it('exposes the api id', () => {
    expect(apiId).toBe('simulation.profile.revokeApproved');
  });

  it('revokes an approved record on the happy path', async () => {
    const deps = makeDeps(approvedRecord);
    const result = await revokeApprovedHandler(validInput, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('REVOKED');
    expect(result.data.revokedBy).toBe('user-b');
    expect(result.data.reason).toBe('compliance issue');
    expect(result.data.revokedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(result.data.idempotentReplay).toBe(false);
    expect(deps.repo.saved).toHaveLength(1);
    expect(deps.repo.saved[0]?.status).toBe('REVOKED');
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const deps = makeDeps(approvedRecord);
    const result = await revokeApprovedHandler({ profileId: 'prof-1' }, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_INPUT');
    expect(deps.repo.saved).toHaveLength(0);
  });

  it('rejects non-object input', async () => {
    const deps = makeDeps(approvedRecord);
    const result = await revokeApprovedHandler(null, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_INPUT');
  });

  it('returns NOT_FOUND when the approval does not exist', async () => {
    const deps = makeDeps(null);
    const result = await revokeApprovedHandler(validInput, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('replays idempotently on duplicate submission', async () => {
    const deps = makeDeps(approvedRecord);
    const first = await revokeApprovedHandler(validInput, deps);
    expect(first.ok).toBe(true);
    const second = await revokeApprovedHandler(validInput, deps);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.revokedAt).toBe(first.data.revokedAt);
    expect(deps.repo.saved).toHaveLength(1);
  });

  it('service replays when record already revoked', async () => {
    const revoked: ProfileApprovalRecord = {
      ...approvedRecord,
      status: 'REVOKED',
      revokedAt: '2024-04-10T00:00:00.000Z',
      revokedBy: 'user-c',
      revokeReason: 'earlier revoke',
    };
    const deps = makeDeps(revoked);
    const service = new RevokeApprovedService(deps);
    const result = await service.execute(validInput);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.idempotentReplay).toBe(true);
    expect(result.data.revokedBy).toBe('user-c');
    expect(result.data.reason).toBe('earlier revoke');
    expect(deps.repo.saved).toHaveLength(0);
  });
});
