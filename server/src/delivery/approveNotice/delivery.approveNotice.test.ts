import { describe, expect, it } from 'vitest';
import {
  createApproveNoticeHandler,
  computeRequestFingerprint,
  type ApprovalRecord,
  type ApproveNoticeRequest,
  type DeliveryRepo,
  type NoticeRecord,
} from './delivery.approveNotice.handler.js';

interface FakeState {
  notices: Map<string, NoticeRecord>;
  approvals: Map<string, ApprovalRecord>;
}

function createFakeRepo(seed: NoticeRecord[]): { repo: DeliveryRepo; state: FakeState } {
  const state: FakeState = {
    notices: new Map(seed.map((n) => [n.noticeId, { ...n }])),
    approvals: new Map(),
  };

  const repo: DeliveryRepo = {
    async findNotice(noticeId) {
      const found = state.notices.get(noticeId);
      return found ? { ...found } : null;
    },
    async findApprovalByIdempotencyKey(noticeId, idempotencyKey) {
      const found = state.approvals.get(`${noticeId}::${idempotencyKey}`);
      return found ? { ...found } : null;
    },
    async applyApproval(input) {
      const record: ApprovalRecord = {
        noticeId: input.noticeId,
        idempotencyKey: input.idempotencyKey,
        approverId: input.approverId,
        decision: input.decision,
        comment: input.comment,
        approvedAt: input.approvedAt,
      };
      state.approvals.set(`${input.noticeId}::${input.idempotencyKey}`, record);
      const notice = state.notices.get(input.noticeId);
      if (notice) {
        notice.status = input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
        notice.approverId = input.approverId;
        notice.approvedAt = input.approvedAt;
      }
      return { ...record };
    },
  };

  return { repo, state };
}

const fixedClock = { now: () => new Date('2024-05-01T10:00:00.000Z') };

function pendingNotice(noticeId = 'notice-001'): NoticeRecord {
  return {
    noticeId,
    tenantId: 'tenant-1',
    status: 'PENDING',
    approverId: null,
    approvedAt: null,
  };
}

function validRequest(overrides: Partial<ApproveNoticeRequest> = {}): ApproveNoticeRequest {
  return {
    noticeId: 'notice-001',
    approverId: 'user-42',
    decision: 'APPROVE',
    comment: 'looks good',
    idempotencyKey: 'idem-key-0001',
    ...overrides,
  };
}

describe('delivery.approveNotice handler', () => {
  it('approves a pending notice on the happy path', async () => {
    const { repo, state } = createFakeRepo([pendingNotice()]);
    const handler = createApproveNoticeHandler({ repo, clock: fixedClock });

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.noticeId).toBe('notice-001');
      expect(result.data.status).toBe('APPROVED');
      expect(result.data.approverId).toBe('user-42');
      expect(result.data.approvedAt).toBe('2024-05-01T10:00:00.000Z');
      expect(result.data.idempotencyKey).toBe('idem-key-0001');
    }
    expect(state.notices.get('notice-001')?.status).toBe('APPROVED');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { repo } = createFakeRepo([pendingNotice()]);
    const handler = createApproveNoticeHandler({ repo, clock: fixedClock });

    const badDecision = await handler({ ...validRequest(), decision: 'MAYBE' });
    expect(badDecision.ok).toBe(false);
    if (!badDecision.ok) {
      expect(badDecision.error.code).toBe('INVALID_ARGUMENT');
      expect(badDecision.error.details?.field).toBe('decision');
    }

    const badKey = await handler({ ...validRequest(), idempotencyKey: 'short' });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) {
      expect(badKey.error.code).toBe('INVALID_ARGUMENT');
      expect(badKey.error.details?.field).toBe('idempotencyKey');
    }

    const notObject = await handler('not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { repo, state } = createFakeRepo([pendingNotice()]);
    const handler = createApproveNoticeHandler({ repo, clock: fixedClock });

    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
    }
    expect(state.approvals.size).toBe(1);
  });

  it('returns CONFLICT when the same key is reused with a different payload', async () => {
    const { repo } = createFakeRepo([pendingNotice()]);
    const handler = createApproveNoticeHandler({ repo, clock: fixedClock });

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);

    const conflicting = await handler(validRequest({ decision: 'REJECT' }));
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.error.code).toBe('CONFLICT');
    }
  });

  it('returns NOT_FOUND for an unknown notice', async () => {
    const { repo } = createFakeRepo([]);
    const handler = createApproveNoticeHandler({ repo, clock: fixedClock });

    const result = await handler(validRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });

  it('computes a stable request fingerprint', () => {
    const a = computeRequestFingerprint(validRequest());
    const b = computeRequestFingerprint(validRequest());
    const c = computeRequestFingerprint(validRequest({ decision: 'REJECT' }));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
