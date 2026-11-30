import { describe, it, expect, beforeEach } from 'vitest';
import {
  changeApprovedNoticeHandler,
  validateRequest,
  DeliveryError,
  type DeliveryRepo,
  type ChangeRecord,
  type NoticeRecord,
} from './delivery.changeApprovedNotice.handler.js';

class InMemoryRepo implements DeliveryRepo {
  changes = new Map<string, ChangeRecord>();
  notices = new Map<string, NoticeRecord>();

  async getChange(changeId: string): Promise<ChangeRecord | null> {
    return this.changes.get(changeId) ?? null;
  }

  async findNoticeByIdempotencyKey(idempotencyKey: string): Promise<NoticeRecord | null> {
    for (const n of this.notices.values()) {
      if (n.idempotencyKey === idempotencyKey) return n;
    }
    return null;
  }

  async insertNotice(record: NoticeRecord): Promise<void> {
    this.notices.set(record.noticeId, record);
  }
}

function validInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    changeId: 'chg-001',
    approvedBy: 'user-42',
    channels: ['email', 'inapp'],
    idempotencyKey: 'idem-001',
    ...overrides,
  };
}

describe('delivery.changeApprovedNotice', () => {
  let repo: InMemoryRepo;

  beforeEach(() => {
    repo = new InMemoryRepo();
    repo.changes.set('chg-001', { changeId: 'chg-001', status: 'approved', approvedBy: 'user-42' });
  });

  it('正常路径：已批准变更发出通知', async () => {
    const res = await changeApprovedNoticeHandler(validInput(), repo);
    expect(res.status).toBe('sent');
    expect(res.changeId).toBe('chg-001');
    expect(res.channels).toEqual(['email', 'inapp']);
    expect(res.noticeId).toBeTruthy();
    expect(repo.notices.size).toBe(1);
  });

  it('参数非法：缺少 changeId 抛 INVALID_ARGUMENT', async () => {
    await expect(changeApprovedNoticeHandler(validInput({ changeId: '' }), repo)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(() => validateRequest(validInput({ channels: [] }))).toThrow(DeliveryError);
    expect(() => validateRequest(validInput({ channels: ['fax'] }))).toThrow(/invalid channel/);
  });

  it('重复提交（幂等）：相同 idempotencyKey 返回 duplicate 且不重复写入', async () => {
    const first = await changeApprovedNoticeHandler(validInput(), repo);
    const second = await changeApprovedNoticeHandler(validInput(), repo);
    expect(second.status).toBe('duplicate');
    expect(second.noticeId).toBe(first.noticeId);
    expect(repo.notices.size).toBe(1);
  });

  it('变更未批准：抛 CHANGE_NOT_APPROVED', async () => {
    repo.changes.set('chg-002', { changeId: 'chg-002', status: 'pending' });
    await expect(
      changeApprovedNoticeHandler(validInput({ changeId: 'chg-002', idempotencyKey: 'idem-002' }), repo),
    ).rejects.toMatchObject({ code: 'CHANGE_NOT_APPROVED' });
  });

  it('幂等键冲突：同一 key 用于不同变更单抛 IDEMPOTENCY_CONFLICT', async () => {
    repo.changes.set('chg-003', { changeId: 'chg-003', status: 'approved' });
    await changeApprovedNoticeHandler(validInput(), repo);
    await expect(
      changeApprovedNoticeHandler(validInput({ changeId: 'chg-003' }), repo),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
});
