import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  RESULT_KIND,
  SCHEMA_VERSION,
  createInMemoryStore,
  handleValidateDraft,
  type RuleValidateDraftDeps,
  type ValidateDraftRequest,
} from './rule.validateDraft.handler.js';

const FIXED_NOW = new Date('2024-05-20T08:30:00.123Z');
const RULE_REVISION_ID = '11111111-1111-4111-8111-111111111111';
const RULE_CONTROL_ID = '22222222-2222-4222-8222-222222222222';
const SUITE_REVISION_ID = '33333333-3333-4333-8333-333333333333';

function makeRequest(): ValidateDraftRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-rule-validate-draft-0001',
    businessDate: '2024-05-20',
    reason: 'validate draft rule revision before approval',
    payload: {
      ruleRevision: { id: RULE_REVISION_ID, expectedVersion: '7' },
      ruleControl: { id: RULE_CONTROL_ID, expectedVersion: '3' },
      contentDigest: 'a'.repeat(64),
      scopeDigest: 'b'.repeat(64),
      validationSuiteRevisionId: SUITE_REVISION_ID,
    },
  };
}

function makeDeps(): Required<RuleValidateDraftDeps> {
  let counter = 0;
  return {
    store: createInMemoryStore(),
    now: () => FIXED_NOW,
    newId: () => `00000000-0000-4000-8000-${String((counter += 1)).padStart(12, '0')}`,
  };
}

describe('rule.validateDraft handler', () => {
  it('validates the draft and returns a completed receipt with committed CAS versions', async () => {
    const deps = makeDeps();

    const result = await handleValidateDraft(makeRequest(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success result');

    expect(result.status).toBe(200);
    expect(result.body.status).toBe('completed');
    expect(result.body.receipt.commandCode).toBe(COMMAND_CODE);
    expect(result.body.receipt.resultKind).toBe(RESULT_KIND);
    expect(result.body.receipt.replayed).toBe(false);
    expect(result.body.receipt.idempotencyKey).toBe('idem-rule-validate-draft-0001');
    expect(result.body.receipt.completedAt).toBe('2024-05-20T08:30:00.123000Z');
    expect(result.body.receipt.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(result.body.result.ruleRevision).toEqual({ id: RULE_REVISION_ID, rowVersion: '8' });
    expect(result.body.receipt.affectedObjects).toHaveLength(2);
    expect(result.body.receipt.affectedObjects[0]).toEqual({
      objectType: 'business_rule_revision',
      objectId: RULE_REVISION_ID,
      revisionRef: { kind: 'cas', committedVersion: '8' },
    });
    expect(result.body.receipt.affectedObjects[1]).toEqual({
      objectType: 'rule_revision_control',
      objectId: RULE_CONTROL_ID,
      revisionRef: { kind: 'cas', committedVersion: '4' },
    });
    expect(deps.store.revisions.get(RULE_REVISION_ID)?.rowVersion).toBe('8');
    expect(deps.store.controls.get(RULE_CONTROL_ID)?.rowVersion).toBe('4');
  });

  it('replays the stored receipt for a duplicate submission with the same idempotencyKey', async () => {
    const deps = makeDeps();
    const request = makeRequest();

    const first = await handleValidateDraft(request, deps);
    const second = await handleValidateDraft(request, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error('expected success results');

    expect(second.body.receipt.replayed).toBe(true);
    expect(second.body.receipt.receiptId).toBe(first.body.receipt.receiptId);
    expect(second.body.result).toEqual(first.body.result);
    // CAS state must not be bumped twice on replay
    expect(deps.store.revisions.get(RULE_REVISION_ID)?.rowVersion).toBe('8');
    expect(deps.store.controls.get(RULE_CONTROL_ID)?.rowVersion).toBe('4');
  });

  it('rejects a reused idempotencyKey carrying a different payload with IDEMPOTENCY_CONFLICT', async () => {
    const deps = makeDeps();
    const request = makeRequest();

    const first = await handleValidateDraft(request, deps);
    expect(first.ok).toBe(true);

    const conflicting: ValidateDraftRequest = {
      ...request,
      payload: { ...request.payload, contentDigest: 'c'.repeat(64) },
    };
    const second = await handleValidateDraft(conflicting, deps);

    expect(second.ok).toBe(false);
    if (second.ok) throw new Error('expected conflict result');
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(second.body.error.details).toMatchObject({ idempotencyKey: request.idempotencyKey });
  });

  it('rejects an invalid schemaVersion and unknown properties with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const request: Record<string, unknown> = {
      ...makeRequest(),
      schemaVersion: 'u21-native-rule-lifecycle.1',
      unexpectedField: true,
    };

    const result = await handleValidateDraft(request, deps);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected validation failure');
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('INVALID_ARGUMENT');
    const issues = result.body.error.details?.['issues'] as Array<{ path: string; message: string }>;
    expect(Array.isArray(issues)).toBe(true);
    expect(issues.map((issue) => issue.path)).toContain('schemaVersion');
    expect(issues.map((issue) => issue.path)).toContain('unexpectedField');
    expect(deps.store.idempotency.size).toBe(0);
  });

  it('rejects malformed digests, uuid and calendar date values', async () => {
    const request = makeRequest();
    const broken: Record<string, unknown> = {
      ...request,
      businessDate: '2024-02-30',
      payload: {
        ...request.payload,
        ruleRevision: { id: 'not-a-uuid', expectedVersion: '0' },
        contentDigest: 'XYZ',
        scopeDigest: 'b'.repeat(63),
      },
    };

    const result = await handleValidateDraft(broken, makeDeps());

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected validation failure');
    expect(result.status).toBe(400);
    const issues = result.body.error.details?.['issues'] as Array<{ path: string; message: string }>;
    const paths = issues.map((issue) => issue.path);
    expect(paths).toContain('businessDate');
    expect(paths).toContain('payload.ruleRevision.id');
    expect(paths).toContain('payload.ruleRevision.expectedVersion');
    expect(paths).toContain('payload.contentDigest');
    expect(paths).toContain('payload.scopeDigest');
  });

  it('rejects a non-object body with INVALID_ARGUMENT', async () => {
    const result = await handleValidateDraft('not-an-object', makeDeps());

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected validation failure');
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('INVALID_ARGUMENT');
  });

  it('fails the CAS check when the stored rowVersion differs from expectedVersion', async () => {
    const deps = makeDeps();
    deps.store.revisions.set(RULE_REVISION_ID, { id: RULE_REVISION_ID, rowVersion: '9' });

    const result = await handleValidateDraft(makeRequest(), deps);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected version conflict');
    expect(result.status).toBe(409);
    expect(result.body.error.code).toBe('VERSION_CONFLICT');
    expect(result.body.error.details).toMatchObject({
      objectId: RULE_REVISION_ID,
      expectedVersion: '7',
      actualVersion: '9',
    });
    expect(deps.store.revisions.get(RULE_REVISION_ID)?.rowVersion).toBe('9');
    expect(deps.store.idempotency.size).toBe(0);
  });
});
