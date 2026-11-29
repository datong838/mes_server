import { describe, expect, it } from 'vitest';

import {
  createRetireFutureHandler,
  InMemoryRetireFutureRepo,
  type RetireFutureResponse,
} from './rule.retireFuture.handler.js';

const RULE_REVISION_ID = '11111111-1111-4111-8111-111111111111';
const RULE_CONTROL_ID = '22222222-2222-4222-8222-222222222222';
const IMPACT_RUN_ID = '33333333-3333-4333-8333-333333333333';
const APPROVAL_ID = '44444444-4444-4444-8444-444444444444';
const RECEIPT_ID = '55555555-5555-4555-8555-555555555555';
const CONTENT_DIGEST = 'a'.repeat(64);
const SCOPE_DIGEST = 'b'.repeat(64);
const FIXED_NOW = new Date('2024-06-01T12:00:00.000Z');
const IDEMPOTENCY_KEY = 'idem-rule-retire-future-0001';

function buildRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-native-rule-lifecycle.2',
    idempotencyKey: IDEMPOTENCY_KEY,
    businessDate: '2024-06-01',
    reason: 'retire superseded rule revision at the future effective date',
    payload: {
      ruleRevision: { id: RULE_REVISION_ID, expectedVersion: '3' },
      ruleControl: { id: RULE_CONTROL_ID, expectedVersion: '1' },
      contentDigest: CONTENT_DIGEST,
      scopeDigest: SCOPE_DIGEST,
      retireAt: '2024-07-01T00:00:00.000000Z',
      retirementImpactRunId: IMPACT_RUN_ID,
      governingApprovalRevision: { id: APPROVAL_ID, expectedVersion: '2' },
    },
  };
}

function withPayload(patch: Record<string, unknown>): Record<string, unknown> {
  const base = buildRequest();
  const payload = { ...(base.payload as Record<string, unknown>), ...patch };
  return { ...base, payload };
}

function setup(): { handler: ReturnType<typeof createRetireFutureHandler> } {
  const repo = new InMemoryRetireFutureRepo({
    ruleRevisions: [{ id: RULE_REVISION_ID, rowVersion: '3' }],
    ruleControls: [{ id: RULE_CONTROL_ID, rowVersion: '1' }],
  });
  const handler = createRetireFutureHandler({
    repo,
    now: () => FIXED_NOW,
    newId: () => RECEIPT_ID,
  });
  return { handler };
}

function expectSuccess(result: Awaited<ReturnType<ReturnType<typeof setup>['handler']>>): RetireFutureResponse {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected success, received ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

describe('rule.retireFuture handler', () => {
  it('schedules the retirement and returns a completed receipt with CAS refs', async () => {
    const { handler } = setup();

    const response = expectSuccess(await handler(buildRequest()));

    expect(response.status).toBe('completed');
    expect(response.receipt.receiptId).toBe(RECEIPT_ID);
    expect(response.receipt.commandCode).toBe('rule.retireFuture');
    expect(response.receipt.resultKind).toBe('native_retireFuture_completed');
    expect(response.receipt.idempotencyKey).toBe(IDEMPOTENCY_KEY);
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-06-01T12:00:00.000000Z');
    expect(response.receipt.affectedObjects.length).toBeGreaterThanOrEqual(2);

    const identities = response.receipt.affectedObjects.map(
      (object) => `${object.objectType}|${object.objectId}|${object.revisionRef.committedVersion}`,
    );
    expect(new Set(identities).size).toBe(identities.length);

    expect(response.result.ruleRevision).toEqual({ id: RULE_REVISION_ID, rowVersion: '4' });
    expect(response.result.ruleControl).toEqual({ id: RULE_CONTROL_ID, rowVersion: '2' });
  });

  it('rejects invalid arguments with INVALID_ARGUMENT and never mutates state', async () => {
    const cases: Array<[string, unknown]> = [
      ['missing body', undefined],
      ['non-object body', 'not-an-object'],
      ['unknown top-level field', { ...buildRequest(), extra: true }],
      ['wrong schemaVersion', { ...buildRequest(), schemaVersion: 'u21-native-rule-lifecycle.1' }],
      ['empty idempotencyKey', { ...buildRequest(), idempotencyKey: '' }],
      ['overlong idempotencyKey', { ...buildRequest(), idempotencyKey: 'k'.repeat(129) }],
      ['impossible businessDate', { ...buildRequest(), businessDate: '2024-13-01' }],
      ['empty reason', { ...buildRequest(), reason: '' }],
      ['missing payload', { ...buildRequest(), payload: undefined }],
      ['leading-zero expectedVersion', withPayload({ ruleRevision: { id: RULE_REVISION_ID, expectedVersion: '03' } })],
      ['non-uuid ruleControl id', withPayload({ ruleControl: { id: 'nope', expectedVersion: '1' } })],
      ['uppercase digest', withPayload({ contentDigest: 'A'.repeat(64) })],
      ['retireAt without microseconds', withPayload({ retireAt: '2024-07-01T00:00:00.000Z' })],
      ['non-uuid impact run id', withPayload({ retirementImpactRunId: 'not-a-uuid' })],
    ];

    for (const [label, request] of cases) {
      const { handler } = setup();
      const result = await handler(request);
      expect(result.ok, label).toBe(false);
      if (!result.ok) {
        expect(result.error.code, label).toBe('INVALID_ARGUMENT');
      }
    }

    const { handler } = setup();
    const afterAll = expectSuccess(await handler(buildRequest()));
    expect(afterAll.result.ruleRevision.rowVersion).toBe('4');
  });

  it('replays the stored receipt for a repeated idempotencyKey without re-applying CAS', async () => {
    const { handler } = setup();

    const first = expectSuccess(await handler(buildRequest()));
    const second = expectSuccess(await handler(buildRequest()));

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result).toEqual(first.result);
    expect(second.result.ruleRevision.rowVersion).toBe('4');
    expect(second.result.ruleControl.rowVersion).toBe('2');
  });

  it('rejects a replayed idempotencyKey carrying a different payload with IDEMPOTENCY_CONFLICT', async () => {
    const { handler } = setup();

    expectSuccess(await handler(buildRequest()));
    const conflict = await handler({ ...buildRequest(), reason: 'a completely different reason' });

    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(conflict.error.details).toEqual({ idempotencyKey: IDEMPOTENCY_KEY });
    }
  });

  it('rejects a stale expectedVersion with VERSION_CONFLICT and leaves the aggregate untouched', async () => {
    const { handler } = setup();

    const stale = withPayload({ ruleRevision: { id: RULE_REVISION_ID, expectedVersion: '9' } });
    const failed = await handler(stale);
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('VERSION_CONFLICT');
    }

    const retried = expectSuccess(await handler(buildRequest()));
    expect(retried.result.ruleRevision.rowVersion).toBe('4');
    expect(retried.result.ruleControl.rowVersion).toBe('2');
  });

  it('returns NOT_FOUND when the rule revision or its control row does not exist', async () => {
    const { handler } = setup();

    const missingRevision = withPayload({
      ruleRevision: { id: '99999999-9999-4999-8999-999999999999', expectedVersion: '1' },
    });
    const revisionResult = await handler(missingRevision);
    expect(revisionResult.ok).toBe(false);
    if (!revisionResult.ok) {
      expect(revisionResult.error.code).toBe('NOT_FOUND');
    }

    const missingControl = withPayload({
      ruleControl: { id: '88888888-8888-4888-8888-888888888888', expectedVersion: '1' },
    });
    const controlResult = await handler(missingControl);
    expect(controlResult.ok).toBe(false);
    if (!controlResult.ok) {
      expect(controlResult.error.code).toBe('NOT_FOUND');
    }
  });
});
