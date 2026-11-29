import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  COMPLETED_AT_PATTERN,
  RESULT_KIND,
  RuleSimulateDraftError,
  SCHEMA_VERSION,
  createInMemoryDeps,
  handleRuleSimulateDraft,
  type SimulateDraftDeps,
} from './rule.simulateDraft.handler.js';

const REVISION_ID = '11111111-1111-4111-8111-111111111111';
const CONTROL_ID = '33333333-3333-4333-8333-333333333333';
const POLICY_ID = '44444444-4444-4444-8444-444444444444';
const RECEIPT_ID = '22222222-2222-4222-8222-222222222222';
const CONTENT_DIGEST = 'a'.repeat(64);
const SCOPE_DIGEST = 'b'.repeat(64);
const FIXED_NOW = new Date('2024-05-01T10:00:00.123Z');

function buildDeps(): SimulateDraftDeps {
  const deps = createInMemoryDeps({ now: () => FIXED_NOW, newId: () => RECEIPT_ID });
  deps.ruleRevisions.seed(REVISION_ID, { id: REVISION_ID, rowVersion: '7', status: 'draft' });
  return deps;
}

function buildRequest(): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-simulate-1',
    businessDate: '2024-05-01',
    reason: 'preview rule change before publish',
    payload: {
      ruleRevision: { id: REVISION_ID, expectedVersion: '7' },
      ruleControl: { id: CONTROL_ID, expectedVersion: '3' },
      contentDigest: CONTENT_DIGEST,
      scopeDigest: SCOPE_DIGEST,
      evaluationKind: 'simulation',
      evaluationPolicyRevision: { id: POLICY_ID, expectedVersion: '1' },
    },
  };
}

async function captureError(promise: Promise<unknown>): Promise<RuleSimulateDraftError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RuleSimulateDraftError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the handler to reject');
}

describe('rule.simulateDraft handler', () => {
  it('returns a completed receipt with the simulated rule revision (happy path)', async () => {
    const deps = buildDeps();
    const response = await handleRuleSimulateDraft(buildRequest(), deps);

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe(RESULT_KIND);
    expect(response.receipt.receiptId).toBe(RECEIPT_ID);
    expect(response.receipt.idempotencyKey).toBe('idem-simulate-1');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.affectedObjects).toEqual([]);
    expect(response.receipt.completedAt).toBe('2024-05-01T10:00:00.123000Z');
    expect(COMPLETED_AT_PATTERN.test(response.receipt.completedAt)).toBe(true);
    expect(response.result.ruleRevision).toEqual({
      id: REVISION_ID,
      rowVersion: '7',
      status: 'draft',
    });
  });

  it('replays the stored receipt for a duplicate idempotencyKey (idempotent replay)', async () => {
    const deps = buildDeps();
    const first = await handleRuleSimulateDraft(buildRequest(), deps);
    const second = await handleRuleSimulateDraft(buildRequest(), deps);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result).toEqual(first.result);
    expect(deps.idempotency.size).toBe(1);
  });

  it('rejects a duplicate idempotencyKey carrying a different payload (conflict)', async () => {
    const deps = buildDeps();
    await handleRuleSimulateDraft(buildRequest(), deps);

    const mutated = buildRequest();
    mutated.reason = 'different reason for the same key';

    const error = await captureError(handleRuleSimulateDraft(mutated, deps));
    expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
    expect(error.httpStatus).toBe(409);
  });

  it('rejects an unsupported schemaVersion (invalid parameter)', async () => {
    const deps = buildDeps();
    const request = buildRequest();
    request.schemaVersion = 'u21-native-rule-lifecycle.1';

    const error = await captureError(handleRuleSimulateDraft(request, deps));
    expect(error.code).toBe('SCHEMA_VERSION_MISMATCH');
    expect(error.httpStatus).toBe(422);
  });

  it('rejects a malformed payload digest and unexpected request properties', async () => {
    const deps = buildDeps();

    const badDigest = buildRequest();
    (badDigest.payload as Record<string, unknown>).contentDigest = 'NOT-A-SHA256';
    const digestError = await captureError(handleRuleSimulateDraft(badDigest, deps));
    expect(digestError.code).toBe('INVALID_ARGUMENT');
    expect(digestError.httpStatus).toBe(400);

    const extraProperty = buildRequest();
    extraProperty.unexpected = true;
    const propertyError = await captureError(handleRuleSimulateDraft(extraProperty, deps));
    expect(propertyError.code).toBe('INVALID_ARGUMENT');
    expect(propertyError.httpStatus).toBe(400);
  });

  it('rejects an unknown rule revision and a stale expectedVersion', async () => {
    const deps = buildDeps();

    const unknownRevision = buildRequest();
    (unknownRevision.payload as Record<string, unknown>).ruleRevision = {
      id: '99999999-9999-4999-8999-999999999999',
      expectedVersion: '1',
    };
    const notFoundError = await captureError(handleRuleSimulateDraft(unknownRevision, deps));
    expect(notFoundError.code).toBe('RULE_REVISION_NOT_FOUND');
    expect(notFoundError.httpStatus).toBe(404);

    const stale = buildRequest();
    (stale.payload as Record<string, unknown>).ruleRevision = {
      id: REVISION_ID,
      expectedVersion: '6',
    };
    const conflictError = await captureError(handleRuleSimulateDraft(stale, deps));
    expect(conflictError.code).toBe('VERSION_CONFLICT');
    expect(conflictError.httpStatus).toBe(409);
  });
});
