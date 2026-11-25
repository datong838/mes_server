import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  COMPLETED_AT_PATTERN,
  InMemoryExemptionBasisRepository,
  createCreateDraftHandler,
  type CommandError,
  type CommandOutcome,
  type CreateDraftResponse,
} from './quality.exemptionBasis.createDraft.handler.js';

const LOT_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const LEGAL_ENTITY_ID = '44444444-4444-4444-8444-444444444444';
const BALANCE_ID = '55555555-5555-4555-8555-555555555555';
const QUALITY_SET_REVISION_ID = '66666666-6666-4666-8666-666666666666';
const SCOPE_POLICY_REVISION_ID = '77777777-7777-4777-8777-777777777777';
const MEMBER_A = '88888888-8888-4888-8888-888888888888';
const MEMBER_B = '99999999-9999-4999-8999-999999999999';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RequestOverrides {
  schemaVersion?: unknown;
  idempotencyKey?: unknown;
  businessDate?: unknown;
  reason?: unknown;
  content?: Record<string, unknown>;
}

function buildRequest(overrides: RequestOverrides = {}): Record<string, unknown> {
  return {
    schemaVersion: 'schemaVersion' in overrides ? overrides.schemaVersion : 'u21-exemption-candidate.1',
    idempotencyKey: 'idempotencyKey' in overrides ? overrides.idempotencyKey : 'idem-0001',
    businessDate: 'businessDate' in overrides ? overrides.businessDate : '2024-05-01',
    reason: 'reason' in overrides ? overrides.reason : 'customer complaint requires exemption basis',
    payload: {
      content: {
        lotId: LOT_ID,
        itemId: ITEM_ID,
        siteId: SITE_ID,
        legalEntityId: LEGAL_ENTITY_ID,
        sourceBalance: { id: BALANCE_ID, expectedVersion: '5' },
        basisMode: 'quality_set_scope',
        qualitySetRevisionId: QUALITY_SET_REVISION_ID,
        specRevisionId: null,
        routeRevisionId: null,
        qualitySetMemberIds: [MEMBER_A, MEMBER_B],
        scopePolicyRevisionId: SCOPE_POLICY_REVISION_ID,
        scope: { purpose: 'production' },
        ...(overrides.content ?? {}),
      },
    },
  };
}

function sequentialIds(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
  };
}

function expectOk(outcome: CommandOutcome): CreateDraftResponse {
  if (!outcome.ok) {
    throw new Error(`expected success but got ${outcome.error.code}: ${outcome.error.message}`);
  }
  return outcome.value;
}

function expectErr(outcome: CommandOutcome): CommandError {
  if (outcome.ok) {
    throw new Error('expected failure but got success');
  }
  return outcome.error;
}

function buildHandler(balances: Record<string, string> = { [BALANCE_ID]: '5' }) {
  const repo = new InMemoryExemptionBasisRepository({ balances });
  const handler = createCreateDraftHandler({
    repo,
    clock: () => new Date('2024-05-01T12:00:00.000Z'),
    newId: sequentialIds(),
  });
  return { repo, handler };
}

describe('quality.exemptionBasis.createDraft handler', () => {
  it('creates an exemption basis draft and returns a completed receipt', async () => {
    const { repo, handler } = buildHandler();

    const response = expectOk(await handler(buildRequest()));

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('exemption_basis_draft_created');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.completedAt).toBe('2024-05-01T12:00:00.000000Z');
    expect(COMPLETED_AT_PATTERN.test(response.receipt.completedAt)).toBe(true);
    expect(UUID_PATTERN.test(response.receipt.receiptId)).toBe(true);
    expect(UUID_PATTERN.test(response.result.draftId)).toBe(true);
    expect(UUID_PATTERN.test(response.result.draftRevisionId)).toBe(true);
    expect(response.result.version).toBe('1');

    const objectTypes = response.receipt.affectedObjects.map((object) => object.objectType);
    expect(objectTypes).toEqual(['domain_draft', 'quality_exemption_basis_control']);
    for (const affected of response.receipt.affectedObjects) {
      expect(affected.revisionRef.kind).toBe('cas');
      expect(BigInt(affected.revisionRef.committedVersion) > 0n).toBe(true);
    }

    const stored = repo.findDraft(response.result.draftId);
    expect(stored).not.toBeNull();
    expect(stored?.command.reason).toBe('customer complaint requires exemption basis');
  });

  it('rejects malformed requests with VALIDATION_ERROR and precise field paths', async () => {
    const { handler } = buildHandler();

    const error = expectErr(
      await handler(
        buildRequest({
          schemaVersion: 'u21-unknown.1',
          idempotencyKey: '',
          businessDate: '2024-02-30',
          content: {
            basisMode: 'psp_guess',
            sourceBalance: { id: 'not-a-uuid', expectedVersion: '0' },
            qualitySetMemberIds: [MEMBER_A, MEMBER_A],
          },
        }),
      ),
    );

    expect(error.code).toBe('VALIDATION_ERROR');
    const paths = error.details.map((issue) => issue.path);
    expect(paths).toContain('$.schemaVersion');
    expect(paths).toContain('$.idempotencyKey');
    expect(paths).toContain('$.businessDate');
    expect(paths).toContain('$.payload.content.basisMode');
    expect(paths).toContain('$.payload.content.sourceBalance.id');
    expect(paths).toContain('$.payload.content.sourceBalance.expectedVersion');
    expect(paths).toContain('$.payload.content.qualitySetMemberIds[1]');
  });

  it('replays the same idempotency key without creating a second draft', async () => {
    const { repo, handler } = buildHandler();
    const request = buildRequest({ idempotencyKey: 'idem-replay' });

    const first = expectOk(await handler(request));
    const second = expectOk(await handler(request));

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.version).toBe(first.result.version);
    expect(repo.findDraft(first.result.draftId)).not.toBeNull();

    const other = expectOk(await handler(buildRequest({ idempotencyKey: 'idem-fresh' })));
    expect(other.receipt.replayed).toBe(false);
    expect(other.result.draftId).not.toBe(first.result.draftId);
  });

  it('rejects a reused idempotency key with a different payload', async () => {
    const { handler } = buildHandler();

    expectOk(await handler(buildRequest({ idempotencyKey: 'idem-conflict', reason: 'first reason' })));
    const error = expectErr(
      await handler(buildRequest({ idempotencyKey: 'idem-conflict', reason: 'second reason' })),
    );

    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.details.map((issue) => issue.path)).toContain('$.idempotencyKey');
  });

  it('rejects quality_set_scope without revision or members as BUSINESS_RULE_VIOLATION', async () => {
    const { handler } = buildHandler();

    const error = expectErr(
      await handler(
        buildRequest({
          idempotencyKey: 'idem-rule',
          content: { qualitySetRevisionId: null, qualitySetMemberIds: [] },
        }),
      ),
    );

    expect(error.code).toBe('BUSINESS_RULE_VIOLATION');
    const paths = error.details.map((issue) => issue.path);
    expect(paths).toContain('$.payload.content.qualitySetRevisionId');
    expect(paths).toContain('$.payload.content.qualitySetMemberIds');
  });

  it('rejects a stale source balance expectedVersion as VERSION_CONFLICT', async () => {
    const { handler } = buildHandler({ [BALANCE_ID]: '6' });

    const error = expectErr(await handler(buildRequest({ idempotencyKey: 'idem-cas' })));

    expect(error.code).toBe('VERSION_CONFLICT');
    expect(error.details.map((issue) => issue.path)).toContain(
      '$.payload.content.sourceBalance.expectedVersion',
    );
  });
});
