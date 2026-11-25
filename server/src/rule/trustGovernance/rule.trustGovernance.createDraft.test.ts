import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryCreateDraftRepo,
  RuleCommandError,
  SCHEMA_VERSION,
  createCreateDraftHandler,
} from './rule.trustGovernance.createDraft.handler.js';
import type { RuleErrorCode } from './rule.trustGovernance.createDraft.handler.js';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function firstOrThrow<T>(values: readonly T[], message: string): T {
  const [first] = values;
  if (first === undefined) {
    throw new Error(message);
  }
  return first;
}

function buildRegisterRequest(): Record<string, unknown> {
  const now = Date.now();
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: `idem-${randomUUID()}`,
    businessDate: '2025-03-04',
    reason: 'register publisher signing key under bootstrap authority',
    approvalRef: randomUUID(),
    dependencySnapshotId: randomUUID(),
    payload: {
      governancePolicyRevisionId: randomUUID(),
      sourceEvidenceRevisionIds: [randomUUID(), randomUUID()],
      operation: 'register_key',
      publisherCode: 'PUB-ALPHA',
      keyCode: 'KEY-0001',
      signatureAlgorithmCode: 'ED25519',
      sourceDocumentRevisionId: randomUUID(),
      publicKeyDigest: 'f'.repeat(64),
      validFrom: new Date(now - ONE_DAY_MS).toISOString(),
      validUntil: new Date(now + 365 * ONE_DAY_MS).toISOString(),
      bootstrapAuthorityCode: 'BOOT-AUTH-ALPHA',
    },
  };
}

function buildRevokeRequest(): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: `idem-${randomUUID()}`,
    reason: 'revoke compromised key material',
    approvalRef: randomUUID(),
    dependencySnapshotId: randomUUID(),
    payload: {
      governancePolicyRevisionId: randomUUID(),
      sourceEvidenceRevisionIds: [randomUUID()],
      operation: 'revoke_key',
      keyRevisionId: randomUUID(),
      keyControl: { id: randomUUID(), expectedVersion: '7' },
    },
  };
}

async function expectRuleError(
  promise: Promise<unknown>,
  code: RuleErrorCode,
  httpStatus: number,
): Promise<RuleCommandError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RuleCommandError);
    const ruleError = error as RuleCommandError;
    expect(ruleError.code).toBe(code);
    expect(ruleError.httpStatus).toBe(httpStatus);
    return ruleError;
  }
  throw new Error(`expected RuleCommandError(${code}) but the call resolved successfully`);
}

describe('rule.trustGovernance.createDraft', () => {
  it('creates a draft and returns a completed receipt on the happy path', async () => {
    const repo = new InMemoryCreateDraftRepo();
    const completedAt = '2025-03-04T10:15:30.000Z';
    const handler = createCreateDraftHandler({ repo, now: () => new Date(completedAt) });
    const request = buildRegisterRequest();

    const response = await handler(request);

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe(completedAt);
    expect(response.receipt.idempotencyKey).toBe(request.idempotencyKey);
    expect(response.receipt.receiptId).toMatch(UUID_RE);
    expect(response.receipt.affectedObjects).toHaveLength(1);

    const affected = firstOrThrow(response.receipt.affectedObjects, 'missing affected object');
    expect(affected.objectType).toBe('domain_draft');
    expect(affected.objectId).toMatch(UUID_RE);
    expect(affected.revisionRef).toEqual({ kind: 'cas', committedVersion: '1' });

    const draft = await repo.findDraft(affected.objectId);
    expect(draft).toBeDefined();
    expect(draft?.payload.operation).toBe('register_key');
    expect(draft?.reason).toBe(request.reason);
    expect(draft?.businessDate).toBe('2025-03-04');
    expect(await repo.countDrafts()).toBe(1);
  });

  it('accepts a revoke_key payload variant', async () => {
    const repo = new InMemoryCreateDraftRepo();
    const handler = createCreateDraftHandler({ repo });

    const response = await handler(buildRevokeRequest());

    expect(response.receipt.replayed).toBe(false);
    const affected = firstOrThrow(response.receipt.affectedObjects, 'missing affected object');
    const draft = await repo.findDraft(affected.objectId);
    expect(draft?.payload.operation).toBe('revoke_key');
    if (draft?.payload.operation === 'revoke_key') {
      expect(draft.payload.keyControl.expectedVersion).toBe('7');
    }
  });

  it('rejects invalid input with INVALID_ARGUMENT', async () => {
    const handler = createCreateDraftHandler({ repo: new InMemoryCreateDraftRepo() });

    const missingPayload = buildRegisterRequest();
    delete missingPayload.payload;
    await expectRuleError(handler(missingPayload), 'INVALID_ARGUMENT', 400);

    await expectRuleError(
      handler({ ...buildRegisterRequest(), schemaVersion: 'u20-legacy.1' }),
      'INVALID_ARGUMENT',
      400,
    );

    await expectRuleError(
      handler({ ...buildRegisterRequest(), approvalRef: 'not-a-uuid' }),
      'INVALID_ARGUMENT',
      400,
    );

    await expectRuleError(
      handler({ ...buildRegisterRequest(), unexpectedField: true }),
      'INVALID_ARGUMENT',
      400,
    );

    await expectRuleError(handler('not-an-object'), 'INVALID_ARGUMENT', 400);

    await expectRuleError(
      handler({
        ...buildRegisterRequest(),
        payload: { operation: 'register_key' },
      }),
      'INVALID_ARGUMENT',
      400,
    );
  });

  it('rejects a non-increasing validity window and duplicated evidence ids', async () => {
    const repo = new InMemoryCreateDraftRepo();
    const handler = createCreateDraftHandler({ repo });

    const base = buildRegisterRequest();
    const payload = base.payload as Record<string, unknown>;

    await expectRuleError(
      handler({ ...base, payload: { ...payload, validUntil: payload.validFrom } }),
      'INVALID_ARGUMENT',
      400,
    );

    const duplicatedEvidenceId = randomUUID();
    await expectRuleError(
      handler({
        ...base,
        payload: {
          ...payload,
          sourceEvidenceRevisionIds: [duplicatedEvidenceId, duplicatedEvidenceId],
        },
      }),
      'INVALID_ARGUMENT',
      400,
    );

    expect(await repo.countDrafts()).toBe(0);
  });

  it('replays the stored receipt when the same idempotency key is submitted twice', async () => {
    const repo = new InMemoryCreateDraftRepo();
    let tick = 0;
    const handler = createCreateDraftHandler({
      repo,
      now: () => new Date(Date.UTC(2025, 0, 1, 0, 0, tick++)),
    });
    const request = buildRegisterRequest();

    const first = await handler(request);
    const second = await handler(request);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.idempotencyKey).toBe(first.receipt.idempotencyKey);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(await repo.countDrafts()).toBe(1);
  });

  it('serialises concurrent submissions of the same idempotency key', async () => {
    const repo = new InMemoryCreateDraftRepo();
    const handler = createCreateDraftHandler({ repo });
    const request = buildRegisterRequest();

    const [first, second] = await Promise.all([handler(request), handler(request)]);

    expect(first.receipt.receiptId).toBe(second.receipt.receiptId);
    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(await repo.countDrafts()).toBe(1);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const repo = new InMemoryCreateDraftRepo();
    const handler = createCreateDraftHandler({ repo });
    const request = buildRegisterRequest();

    await handler(request);

    const conflicting = { ...request, reason: 'a completely different audited reason' };
    const error = await expectRuleError(handler(conflicting), 'IDEMPOTENCY_CONFLICT', 409);
    expect(error.details.idempotencyKey).toBe(request.idempotencyKey);
    expect(await repo.countDrafts()).toBe(1);
  });
});
