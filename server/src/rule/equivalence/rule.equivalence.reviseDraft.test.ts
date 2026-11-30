import { describe, it, expect, beforeEach } from 'vitest';
import {
  createReviseDraftHandler,
  createInMemoryRuleRepo,
  isRuleError,
  type EquivalenceRuleDraft,
  type ReviseDraftDeps,
  type ReviseDraftResponse,
  type RuleRepo,
} from './rule.equivalence.reviseDraft.handler.js';

function seedDraft(overrides?: Partial<EquivalenceRuleDraft>): EquivalenceRuleDraft {
  return {
    id: 'draft-1',
    name: 'Equivalence A',
    description: 'initial',
    leftExpression: 'a + b',
    rightExpression: 'b + a',
    status: 'draft',
    revision: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(seed?: EquivalenceRuleDraft[]): ReviseDraftDeps {
  let counter = 0;
  const repo: RuleRepo = createInMemoryRuleRepo(seed);
  return {
    repo,
    newId: () => `receipt-${++counter}`,
    now: () => '2024-02-02T00:00:00.000Z',
  };
}

describe('rule.equivalence.reviseDraft', () => {
  let deps: ReviseDraftDeps;

  beforeEach(() => {
    deps = makeDeps([seedDraft()]);
  });

  it('正常路径：修订草稿并递增 revision', () => {
    const handler = createReviseDraftHandler(deps);
    const result = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-1',
      expectedRevision: 1,
      name: 'Equivalence A (revised)',
      rightExpression: 'b + a + 0',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const value: ReviseDraftResponse = result.value;
    expect(value.resultKind).toBe('revised');
    expect(value.idempotencyKey).toBe('idem-1');
    expect(value.receiptId).toBe('receipt-1');
    expect(value.draft.revision).toBe(2);
    expect(value.draft.name).toBe('Equivalence A (revised)');
    expect(value.draft.rightExpression).toBe('b + a + 0');
    expect(value.draft.leftExpression).toBe('a + b');
    expect(value.draft.updatedAt).toBe('2024-02-02T00:00:00.000Z');

    const persisted = deps.repo.findDraftById('draft-1');
    expect(persisted?.revision).toBe(2);
    expect(persisted?.name).toBe('Equivalence A (revised)');
  });

  it('参数非法：缺少 draftId / 无修订字段 / expectedRevision 非法', () => {
    const handler = createReviseDraftHandler(deps);

    const missingId = handler({ idempotencyKey: 'idem-x', expectedRevision: 1, name: 'n' });
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) {
      expect(missingId.error.code).toBe('INVALID_ARGUMENT');
    }

    const emptyPatch = handler({ draftId: 'draft-1', idempotencyKey: 'idem-y', expectedRevision: 1 });
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) {
      expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');
    }

    const badRevision = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-z',
      expectedRevision: -1,
      name: 'n',
    });
    expect(badRevision.ok).toBe(false);
    if (!badRevision.ok) {
      expect(badRevision.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = handler('not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
      expect(isRuleError(notObject.error)).toBe(true);
    }
  });

  it('重复提交（幂等）：同一 idempotencyKey 回放同一回执，不再递增 revision', () => {
    const handler = createReviseDraftHandler(deps);
    const req = {
      draftId: 'draft-1',
      idempotencyKey: 'idem-dup',
      expectedRevision: 1,
      description: 'updated once',
    };

    const first = handler(req);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.resultKind).toBe('revised');
    expect(first.value.draft.revision).toBe(2);

    const second = handler(req);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.resultKind).toBe('replayed');
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.draft.revision).toBe(2);
    expect(second.value.draft.description).toBe('updated once');

    const persisted = deps.repo.findDraftById('draft-1');
    expect(persisted?.revision).toBe(2);
  });

  it('错误码：不存在返回 NOT_FOUND，版本冲突返回 CONFLICT，非草稿状态返回 IMMUTABLE_STATE', () => {
    const handler = createReviseDraftHandler(deps);

    const notFound = handler({
      draftId: 'missing',
      idempotencyKey: 'idem-nf',
      expectedRevision: 1,
      name: 'x',
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    const conflict = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-cf',
      expectedRevision: 99,
      name: 'x',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('CONFLICT');
    }

    const publishedDeps = makeDeps([seedDraft({ status: 'published' })]);
    const publishedHandler = createReviseDraftHandler(publishedDeps);
    const immutable = publishedHandler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-im',
      expectedRevision: 1,
      name: 'x',
    });
    expect(immutable.ok).toBe(false);
    if (!immutable.ok) {
      expect(immutable.error.code).toBe('IMMUTABLE_STATE');
    }
  });
});
