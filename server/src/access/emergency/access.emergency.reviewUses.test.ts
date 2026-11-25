import { describe, expect, it } from 'vitest';

import {
  SCHEMA_VERSION,
  createInMemoryReviewUsesRepo,
  createReviewUsesHandler,
  type ReviewUsesFailure,
  type ReviewUsesRequest,
  type ReviewUsesResult,
  type ReviewUsesSuccess,
} from './access.emergency.reviewUses.handler.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIXED_NOW = '2024-05-01T12:00:00.000Z';
const VALID_GRANT_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function validRequest(overrides: Partial<ReviewUsesRequest> = {}): ReviewUsesRequest {
  const base: ReviewUsesRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-emergency-review-0001',
    businessDate: '2024-05-01',
    reason: '季度复核：核验紧急授权在有效期内的实际使用范围',
    sourceContext: { kind: 'emergency-grant', docId: 'ctx-emergency-1' },
    grantId: VALID_GRANT_ID,
    reviewer: { actorId: 'auditor-7', role: 'security-auditor' },
    reviewNo: '7',
    reviewedUntil: '2024-05-02T00:00:00Z',
    conclusion: 'satisfactory',
    useManifest: { docId: 'manifest-1', sha256: 'a'.repeat(64) },
    report: { docId: 'report-1', sha256: 'b'.repeat(64) },
    authority: { authorityId: 'auth-1', scope: 'emergency-access' },
  };
  return { ...base, ...overrides };
}

function expectSuccess(result: ReviewUsesResult): ReviewUsesSuccess {
  if (result.ok !== true) {
    throw new Error(`expected success but received ${result.error.code}: ${result.error.message}`);
  }
  return result;
}

function expectFailure(result: ReviewUsesResult): ReviewUsesFailure {
  if (result.ok !== false) {
    throw new Error('expected failure but received success');
  }
  return result;
}

interface Harness {
  readonly handler: (rawInput: unknown) => ReviewUsesResult;
  readonly mintedIds: () => number;
}

function makeHarness(): Harness {
  let minted = 0;
  const handler = createReviewUsesHandler({
    repo: createInMemoryReviewUsesRepo(),
    now: (): Date => new Date(FIXED_NOW),
    newId: (): string => {
      minted += 1;
      return `00000000-0000-4000-8000-${String(minted).padStart(12, '0')}`;
    },
  });
  return { handler, mintedIds: (): number => minted };
}

describe('access.emergency.reviewUses', () => {
  it('受理合规的紧急授权使用复核请求并返回回执', () => {
    const { handler } = makeHarness();
    const request = validRequest();

    const success = expectSuccess(handler(request));

    expect(success.status).toBe(200);
    expect(success.body.schemaVersion).toBe(SCHEMA_VERSION);
    expect(success.body.receiptId).toMatch(UUID_RE);
    expect(success.body.completedAt).toBe(FIXED_NOW);
    expect(success.body.result.reviewId).toMatch(UUID_RE);
    expect(success.body.result.conclusion).toBe('satisfactory');
    expect(success.body.result.authorityEffect).toBe('none');
    expect(success.body.result.followup).toEqual(request.report);
    expect(Object.keys(success.body).sort()).toEqual([
      'completedAt',
      'receiptId',
      'result',
      'schemaVersion',
    ]);
  });

  it('参数非法时返回 400 INVALID_ARGUMENT 并给出字段级问题清单', () => {
    const { handler } = makeHarness();

    const notAnObject = expectFailure(handler(null));
    expect(notAnObject.status).toBe(400);
    expect(notAnObject.error.code).toBe('INVALID_ARGUMENT');
    expect(notAnObject.error.details?.[0]?.path).toBe('$');

    const withoutGrantId: Record<string, unknown> = { ...validRequest() };
    delete withoutGrantId['grantId'];
    const missing = expectFailure(handler(withoutGrantId));
    expect(missing.error.code).toBe('INVALID_ARGUMENT');
    expect(missing.error.details?.map((issue) => issue.path)).toContain('$.grantId');

    const malformed = expectFailure(
      handler({ ...validRequest(), grantId: 'grant-1', reviewedUntil: '2024-05-02 00:00:00' }),
    );
    const malformedPaths = malformed.error.details?.map((issue) => issue.path) ?? [];
    expect(malformedPaths).toContain('$.grantId');
    expect(malformedPaths).toContain('$.reviewedUntil');

    const extra = expectFailure(handler({ ...validRequest(), approvalBypass: true }));
    expect(extra.error.details?.map((issue) => issue.path)).toContain('$.approvalBypass');

    const badConclusion = expectFailure(handler({ ...validRequest(), conclusion: 'unknown' }));
    expect(badConclusion.error.details?.map((issue) => issue.path)).toContain('$.conclusion');
  });

  it('同一 idempotencyKey 重复提交（幂等）返回完全相同的回执', () => {
    const { handler, mintedIds } = makeHarness();

    const first = expectSuccess(handler(validRequest()));
    const second = expectSuccess(handler(validRequest()));

    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(second.body.receiptId).toBe(first.body.receiptId);
    expect(second.body.result.reviewId).toBe(first.body.result.reviewId);
    expect(mintedIds()).toBe(2);
  });

  it('同一 idempotencyKey 携带不同报文时返回 409 IDEMPOTENCY_CONFLICT', () => {
    const { handler } = makeHarness();

    expectSuccess(handler(validRequest()));

    const conflict = expectFailure(
      handler(validRequest({ conclusion: 'issue', reviewNo: '8', idempotencyKey: 'idem-emergency-review-0001' })),
    );

    expect(conflict.status).toBe(409);
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('同一 grantId + reviewNo 使用新幂等键再次提交时返回 409 DUPLICATE_REVIEW', () => {
    const { handler } = makeHarness();

    expectSuccess(handler(validRequest()));

    const duplicate = expectFailure(
      handler(validRequest({ idempotencyKey: 'idem-emergency-review-0002' })),
    );

    expect(duplicate.status).toBe(409);
    expect(duplicate.error.code).toBe('DUPLICATE_REVIEW');
  });
});
