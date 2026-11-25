import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  RESULT_KIND,
  SCHEMA_VERSION,
  createCancelDraftHandler,
  type CancelDraftOutcome,
  type RuleControlRecord,
  type RuleRevisionRecord,
} from './rule.cancelDraft.handler.js';

const REVISION_ID = '11111111-1111-4111-8111-111111111111';
const CONTROL_ID = '22222222-2222-4222-8222-222222222222';
const CONTENT_DIGEST = 'a'.repeat(64);
const SCOPE_DIGEST = 'b'.repeat(64);
const COMPLETED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

interface SeedOverrides {
  revision?: Partial<RuleRevisionRecord>;
  control?: Partial<RuleControlRecord>;
}

function draftSeed(overrides: SeedOverrides = {}) {
  return {
    revisions: [
      {
        id: REVISION_ID,
        rowVersion: '7',
        status: 'draft' as const,
        contentDigest: CONTENT_DIGEST,
        scopeDigest: SCOPE_DIGEST,
        controlId: CONTROL_ID,
        ...overrides.revision,
      },
    ],
    controls: [
      {
        id: CONTROL_ID,
        rowVersion: '3',
        status: 'draft' as const,
        ...overrides.control,
      },
    ],
  };
}

function makePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ruleRevision: { id: REVISION_ID, expectedVersion: '7' },
    ruleControl: { id: CONTROL_ID, expectedVersion: '3' },
    contentDigest: CONTENT_DIGEST,
    scopeDigest: SCOPE_DIGEST,
    resolutionReason: 'the draft was superseded by a newer revision',
    ...overrides,
  };
}

function makeRequest(patch: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-cancel-draft-1',
    businessDate: '2024-06-03',
    reason: 'operator cancelled the obsolete draft',
    payload: makePayload(),
  };
  return { ...base, ...patch };
}

function expectSuccess(outcome: CancelDraftOutcome): Extract<CancelDraftOutcome, { ok: true }> {
  if (outcome.ok !== true) {
    throw new Error(`expected success, got ${outcome.status} ${outcome.body.error.code}`);
  }
  return outcome;
}

function expectFailure(outcome: CancelDraftOutcome): Extract<CancelDraftOutcome, { ok: false }> {
  if (outcome.ok === true) {
    throw new Error('expected failure, got success');
  }
  return outcome;
}

describe('rule.cancelDraft handler', () => {
  it('取消草稿并把回执/受影响对象按契约返回（正常路径）', () => {
    const handler = createCancelDraftHandler(draftSeed());

    const outcome = expectSuccess(handler(makeRequest()));

    expect(outcome.status).toBe(200);
    expect(outcome.body.status).toBe('completed');
    expect(outcome.body.receipt.commandCode).toBe(COMMAND_CODE);
    expect(outcome.body.receipt.resultKind).toBe(RESULT_KIND);
    expect(outcome.body.receipt.idempotencyKey).toBe('idem-cancel-draft-1');
    expect(outcome.body.receipt.replayed).toBe(false);
    expect(outcome.body.receipt.receiptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(outcome.body.receipt.completedAt).toMatch(COMPLETED_AT_RE);
    expect(outcome.body.receipt.affectedObjects).toEqual([
      {
        objectType: 'business_rule_revision',
        objectId: REVISION_ID,
        revisionRef: { kind: 'cas', committedVersion: '8' },
      },
      {
        objectType: 'rule_revision_control',
        objectId: CONTROL_ID,
        revisionRef: { kind: 'cas', committedVersion: '4' },
      },
    ]);
    expect(outcome.body.result.ruleRevision).toEqual({
      id: REVISION_ID,
      rowVersion: '8',
      status: 'cancelled',
    });
    expect(outcome.body.result.ruleControl).toEqual({ id: CONTROL_ID, rowVersion: '4' });
  });

  it('参数非法时返回 400 VALIDATION_ERROR 且不产生副作用', () => {
    const handler = createCancelDraftHandler(draftSeed());

    const missingReason = makeRequest();
    delete missingReason.reason;
    const r1 = expectFailure(handler(missingReason));
    expect(r1.status).toBe(400);
    expect(r1.body.error.code).toBe('VALIDATION_ERROR');
    expect(r1.body.error.field).toBe('reason');

    const badVersion = expectFailure(
      handler(makeRequest({ payload: makePayload({ ruleRevision: { id: REVISION_ID, expectedVersion: '0' } }) })),
    );
    expect(badVersion.status).toBe(400);
    expect(badVersion.body.error.code).toBe('VALIDATION_ERROR');
    expect(badVersion.body.error.field).toBe('payload.ruleRevision.expectedVersion');

    const unknownProperty = expectFailure(handler(makeRequest({ unexpected: true })));
    expect(unknownProperty.status).toBe(400);
    expect(unknownProperty.body.error.code).toBe('VALIDATION_ERROR');
    expect(unknownProperty.body.error.field).toBe('unexpected');

    const badDate = expectFailure(handler(makeRequest({ businessDate: '2024-02-31' })));
    expect(badDate.status).toBe(400);
    expect(badDate.body.error.field).toBe('businessDate');

    // 全部失败后，用合法请求仍能成功，说明失败分支没有写任何状态。
    const ok = expectSuccess(handler(makeRequest()));
    expect(ok.body.result.ruleRevision.rowVersion).toBe('8');
  });

  it('重复提交同一 idempotencyKey 时重放回执（幂等）', () => {
    const handler = createCancelDraftHandler(draftSeed());
    const request = makeRequest();

    const first = expectSuccess(handler(request));
    const second = expectSuccess(handler(makeRequest()));

    expect(first.body.receipt.receiptId).toBe(second.body.receipt.receiptId);
    expect(first.body.receipt.replayed).toBe(false);
    expect(second.body.receipt.replayed).toBe(true);
    expect(second.body.receipt.completedAt).toBe(first.body.receipt.completedAt);
    // 未二次推进版本
    expect(second.body.result.ruleRevision.rowVersion).toBe('8');
    expect(second.body.result.ruleControl.rowVersion).toBe('4');
  });

  it('同一 idempotencyKey 携带不同载荷返回 409 IDEMPOTENCY_CONFLICT', () => {
    const handler = createCancelDraftHandler(draftSeed());

    expectSuccess(handler(makeRequest()));

    const conflict = expectFailure(handler(makeRequest({ reason: 'a totally different reason' })));
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.body.error.field).toBe('idempotencyKey');
  });

  it('expectedVersion 过期返回 409 RULE_VERSION_CONFLICT 且草稿保持可取消', () => {
    const handler = createCancelDraftHandler(draftSeed());

    const stale = expectFailure(
      handler(makeRequest({ payload: makePayload({ ruleRevision: { id: REVISION_ID, expectedVersion: '6' } }) })),
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('RULE_VERSION_CONFLICT');
    expect(stale.body.error.field).toBe('payload.ruleRevision.expectedVersion');

    const retried = expectSuccess(handler(makeRequest()));
    expect(retried.body.result.ruleRevision.rowVersion).toBe('8');
  });

  it('非草稿状态返回 409 RULE_STATE_INVALID', () => {
    const handler = createCancelDraftHandler(draftSeed({ revision: { status: 'published' } }));

    const outcome = expectFailure(handler(makeRequest()));
    expect(outcome.status).toBe(409);
    expect(outcome.body.error.code).toBe('RULE_STATE_INVALID');
    expect(outcome.body.error.field).toBe('payload.ruleRevision.id');
  });

  it('摘要不一致返回 409 DIGEST_MISMATCH，修订不存在返回 404', () => {
    const handler = createCancelDraftHandler(draftSeed());

    const digestMismatch = expectFailure(
      handler(makeRequest({ payload: makePayload({ contentDigest: 'c'.repeat(64) }) })),
    );
    expect(digestMismatch.status).toBe(409);
    expect(digestMismatch.body.error.code).toBe('DIGEST_MISMATCH');
    expect(digestMismatch.body.error.field).toBe('payload.contentDigest');

    const notFound = expectFailure(
      handler(
        makeRequest({
          idempotencyKey: 'idem-cancel-draft-2',
          payload: makePayload({
            ruleRevision: { id: '33333333-3333-4333-8333-333333333333', expectedVersion: '7' },
          }),
        }),
      ),
    );
    expect(notFound.status).toBe(404);
    expect(notFound.body.error.code).toBe('RULE_REVISION_NOT_FOUND');
  });
});
