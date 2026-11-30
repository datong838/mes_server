import { describe, expect, it } from 'vitest';
import {
  createInMemoryDraftRepo,
  createPublishDraftHandler,
  type DraftRecord,
} from './master.team.publishDraft.handler.js';

const FIXED_NOW = new Date('2024-05-06T07:08:09.123Z');
const DRAFT_ID = 'draft-1';

/**
 * 2026-11-30 重写：原测试把 deps 当第一个参数传（`publishDraft(deps, req)` 或
 * `publishDraft(request, deps)` 混淆）、按 `{ok,data}` 取结果、并给 DraftRecord
 * 传了 memberCount 之类的多余字段——类型 18 处报错。现按真实契约重写。
 */
function seedDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    id: DRAFT_ID,
    teamId: 'team-1',
    title: '一号班组',
    status: 'DRAFT',
    publishedAt: null,
    ...overrides,
  };
}

function makeHandler(seed: DraftRecord[] = [seedDraft()]) {
  const repo = createInMemoryDraftRepo(seed);
  let seq = 0;
  const handler = createPublishDraftHandler({
    repo,
    now: () => FIXED_NOW,
    newId: () => `rcpt_${(seq += 1)}`,
  });
  return { handler, repo };
}

function req(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    draftId: DRAFT_ID,
    idempotencyKey: 'idem-1',
    operatorId: 'user-1',
    ...overrides,
  };
}

describe('master.team.publishDraft', () => {
  it('发布成功：status=PUBLISHED、resultKind=PUBLISHED、publishedAt 被写入', () => {
    const { handler, repo } = makeHandler();
    const res = handler(req());

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.resultKind).toBe('PUBLISHED');
    expect(res.value.status).toBe('PUBLISHED');
    expect(res.value.draftId).toBe(DRAFT_ID);
    expect(res.value.publishedAt).toBe(FIXED_NOW.toISOString());

    const stored = repo.findById(DRAFT_ID);
    expect(stored?.status).toBe('PUBLISHED');
    expect(stored?.publishedAt).toBe(FIXED_NOW.toISOString());
  });

  it('幂等重放：同 key 再次发布 → resultKind=IDEMPOTENT_REPLAY，receipt 不变', () => {
    const { handler } = makeHandler();

    const first = handler(req());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = handler(req());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.resultKind).toBe('IDEMPOTENT_REPLAY');
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.publishedAt).toBe(first.value.publishedAt);
  });

  it('参数非法：缺 draftId → INVALID_ARGUMENT', () => {
    const { handler } = makeHandler();
    const res = handler({ idempotencyKey: 'idem-1', operatorId: 'user-1' });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
  });

  it('草稿不存在 → DRAFT_NOT_FOUND', () => {
    const { handler } = makeHandler([]);
    const res = handler(req());

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('DRAFT_NOT_FOUND');
  });

  it('草稿已发布 → DRAFT_ALREADY_PUBLISHED', () => {
    const { handler } = makeHandler([
      seedDraft({ status: 'PUBLISHED', publishedAt: '2024-01-01T00:00:00.000Z' }),
    ]);
    const res = handler(req({ idempotencyKey: 'idem-other' }));

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('DRAFT_ALREADY_PUBLISHED');
    expect(res.error.details).toMatchObject({ draftId: DRAFT_ID });
  });
});
