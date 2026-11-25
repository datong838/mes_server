import { beforeEach, describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  SCHEMA_VERSION,
  SOURCE_CONTENT_CONTRACT_CODE,
  getDraftById,
  handleCreateDraft,
  resetCreateDraftStore,
} from './production.order.createDraft.handler.js';

const SITE_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const SPEC_REVISION_ID = '33333333-3333-4333-8333-333333333333';
const APPROVAL_REF = '44444444-4444-4444-8444-444444444444';
const SNAPSHOT_ID = '55555555-5555-4555-8555-555555555555';

const BIGINT_DECIMAL_PATTERN = /^[1-9][0-9]{0,18}$/;

function buildRequest(): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-production-order-create-draft-1',
    businessDate: '2025-03-04',
    reason: 'create draft order for the morning shift',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      site: { id: SITE_ID, expectedVersion: '7' },
      item: { id: ITEM_ID, expectedVersion: '9223372036854775807' },
      specRevision: { id: SPEC_REVISION_ID, expectedVersion: '1' },
    },
  };
}

beforeEach(() => {
  resetCreateDraftStore();
});

describe('production.order.createDraft', () => {
  it('creates a draft and returns a completed receipt on the happy path', () => {
    const outcome = handleCreateDraft(buildRequest());

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.status).toBe(201);
    expect(outcome.response.status).toBe('completed');

    const { receipt, result } = outcome.response;
    expect(receipt.commandCode).toBe(COMMAND_CODE);
    expect(receipt.idempotencyKey).toBe('idem-production-order-create-draft-1');
    expect(receipt.resultKind).toBe('draft');
    expect(receipt.replayed).toBe(false);
    expect(receipt.affectedObjects).toHaveLength(1);
    expect(receipt.affectedObjects[0]?.objectType).toBe('production.order.draft');
    expect(receipt.affectedObjects[0]?.objectId).toBe(result.draftId);
    expect(receipt.affectedObjects[0]?.revisionRef.kind).toBe('cas');
    expect(receipt.affectedObjects[0]?.revisionRef.committedVersion).toMatch(BIGINT_DECIMAL_PATTERN);
    expect(typeof receipt.receiptId).toBe('string');
    expect(receipt.completedAt.endsWith('Z')).toBe(true);

    expect(result.state).toBe('draft');
    expect(result.sourceContentContractCode).toBe(SOURCE_CONTENT_CONTRACT_CODE);
    expect(result.draftVersion).toMatch(BIGINT_DECIMAL_PATTERN);
    expect(result.draftId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(result.draftRevisionId).toMatch(/^[0-9a-f-]{36}$/i);

    const stored = getDraftById(result.draftId);
    expect(stored?.businessDate).toBe('2025-03-04');
    expect(stored?.approvalRef).toBe(APPROVAL_REF);
  });

  it('rejects an invalid request body with INVALID_REQUEST and field paths', () => {
    const broken = buildRequest();
    broken['schemaVersion'] = 'u21-production-source-origin.0';
    broken['businessDate'] = '2025-02-30';
    broken['approvalRef'] = 'not-a-uuid';
    broken['payload'] = {
      site: { id: SITE_ID, expectedVersion: '0' },
      item: { id: ITEM_ID, expectedVersion: '9223372036854775808' },
      specRevision: { id: 'not-a-uuid', expectedVersion: '1' },
    };
    broken['unexpectedField'] = true;

    const outcome = handleCreateDraft(broken);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;

    expect(outcome.status).toBe(400);
    expect(outcome.error.code).toBe('INVALID_REQUEST');
    const paths = (outcome.error.details ?? []).map((issue) => issue.path);
    expect(paths).toContain('$.schemaVersion');
    expect(paths).toContain('$.businessDate');
    expect(paths).toContain('$.approvalRef');
    expect(paths).toContain('$.unexpectedField');
    expect(paths).toContain('$.payload.site.expectedVersion');
    expect(paths).toContain('$.payload.item.expectedVersion');
    expect(paths).toContain('$.payload.specRevision.id');
  });

  it('rejects a non-object body and a missing reason', () => {
    const nullOutcome = handleCreateDraft(null);
    expect(nullOutcome.ok).toBe(false);
    if (!nullOutcome.ok) {
      expect(nullOutcome.status).toBe(400);
      expect(nullOutcome.error.code).toBe('INVALID_REQUEST');
      expect(nullOutcome.error.details?.[0]?.path).toBe('$');
    }

    const body = buildRequest();
    delete body['reason'];
    const missingReason = handleCreateDraft(body);
    expect(missingReason.ok).toBe(false);
    if (!missingReason.ok) {
      expect(missingReason.status).toBe(400);
      expect((missingReason.error.details ?? []).map((issue) => issue.path)).toContain('$.reason');
    }
  });

  it('replays the stored receipt for a repeated idempotencyKey (idempotent)', () => {
    const first = handleCreateDraft(buildRequest());
    const second = handleCreateDraft(buildRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(first.response.receipt.replayed).toBe(false);
    expect(second.response.receipt.replayed).toBe(true);
    expect(second.response.receipt.receiptId).toBe(first.response.receipt.receiptId);
    expect(second.response.receipt.completedAt).toBe(first.response.receipt.completedAt);
    expect(second.response.result.draftId).toBe(first.response.result.draftId);
    expect(second.response.result.draftRevisionId).toBe(first.response.result.draftRevisionId);
  });

  it('rejects reuse of an idempotencyKey with a different body via IDEMPOTENCY_CONFLICT', () => {
    const first = handleCreateDraft(buildRequest());
    expect(first.ok).toBe(true);

    const conflicting = buildRequest();
    conflicting['reason'] = 'a completely different reason';
    const outcome = handleCreateDraft(conflicting);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;

    expect(outcome.status).toBe(409);
    expect(outcome.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(outcome.error.message).toContain('idem-production-order-create-draft-1');
  });
});
