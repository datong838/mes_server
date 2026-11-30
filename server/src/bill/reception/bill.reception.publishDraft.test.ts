import { describe, it, expect, beforeEach } from 'vitest';
import {
  handler,
  publishDraft,
  ReceptionDraftRepo,
} from './bill.reception.publishDraft.handler.js';

describe('bill.reception.publishDraft', () => {
  let repo: ReceptionDraftRepo;

  beforeEach(() => {
    repo = new ReceptionDraftRepo();
    repo.seedDraft('rcpt-001', 2);
  });

  it('正常路径：发布草稿成功', () => {
    const resp = handler(
      {
        receiptId: 'rcpt-001',
        idempotencyKey: 'idem-1',
        operatorId: 'user-1',
        remark: 'ok',
      },
      repo,
    );
    expect(resp.ok).toBe(true);
    expect(resp.code).toBe('OK');
    expect(resp.resultKind).toBe('published');
    expect(resp.receiptId).toBe('rcpt-001');
    expect(resp.idempotencyKey).toBe('idem-1');
    expect(typeof resp.publishedAt).toBe('string');
    expect(repo.findDraft('rcpt-001')?.status).toBe('published');
  });

  it('参数非法：缺少 receiptId / idempotencyKey / operatorId', () => {
    const missingReceipt = handler(
      { idempotencyKey: 'idem-1', operatorId: 'user-1' },
      repo,
    );
    expect(missingReceipt.ok).toBe(false);
    expect(missingReceipt.code).toBe('INVALID_ARGUMENT');

    const missingKey = handler(
      { receiptId: 'rcpt-001', operatorId: 'user-1' },
      repo,
    );
    expect(missingKey.ok).toBe(false);
    expect(missingKey.code).toBe('INVALID_ARGUMENT');

    const missingOperator = handler(
      { receiptId: 'rcpt-001', idempotencyKey: 'idem-1' },
      repo,
    );
    expect(missingOperator.ok).toBe(false);
    expect(missingOperator.code).toBe('INVALID_ARGUMENT');

    const notObject = handler('bad', repo);
    expect(notObject.ok).toBe(false);
    expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交（幂等）：同一 idempotencyKey 返回同一结果', () => {
    const req = {
      receiptId: 'rcpt-001',
      idempotencyKey: 'idem-dup',
      operatorId: 'user-1',
    };
    const first = handler(req, repo);
    const second = handler(req, repo);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.resultKind).toBe(first.resultKind);
    expect(second.publishedAt).toBe(first.publishedAt);
  });

  it('幂等键复用但请求内容不同：返回 IDEMPOTENCY_MISMATCH', () => {
    handler(
      { receiptId: 'rcpt-001', idempotencyKey: 'idem-x', operatorId: 'user-1' },
      repo,
    );
    const resp = handler(
      { receiptId: 'rcpt-001', idempotencyKey: 'idem-x', operatorId: 'user-2' },
      repo,
    );
    expect(resp.ok).toBe(false);
    expect(resp.code).toBe('IDEMPOTENCY_MISMATCH');
  });

  it('草稿不存在：返回 NOT_FOUND', () => {
    const resp = handler(
      { receiptId: 'rcpt-404', idempotencyKey: 'idem-404', operatorId: 'user-1' },
      repo,
    );
    expect(resp.ok).toBe(false);
    expect(resp.code).toBe('NOT_FOUND');
  });

  it('service 层：已发布草稿用新幂等键再次发布返回 CONFLICT_STATE', () => {
    const first = publishDraft(repo, {
      receiptId: 'rcpt-001',
      idempotencyKey: 'idem-a',
      operatorId: 'user-1',
    });
    expect(first.ok).toBe(true);

    const second = publishDraft(repo, {
      receiptId: 'rcpt-001',
      idempotencyKey: 'idem-b',
      operatorId: 'user-1',
    });
    expect(second.ok).toBe(false);
    expect(second.code).toBe('CONFLICT_STATE');
  });
});
