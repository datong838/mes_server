import { describe, expect, it } from 'vitest';
import {
  InMemoryQualityPublishRepo,
  handlePublishDraftPlan,
  type CommandError,
  type CommandResult,
  type PublishDraftPlanDeps,
  type PublishDraftPlanRequest,
} from './quality.publishDraftPlan.handler.js';

const APPROVAL_ID = '11111111-1111-4111-8111-111111111111';
const SNAPSHOT_ID = '22222222-2222-4222-8222-222222222222';
const DRAFT_ID = '33333333-3333-4333-8333-333333333333';
const VALIDATION_ID = '44444444-4444-4444-8444-444444444444';
const SCOPE_POLICY_ID = '55555555-5555-4555-8555-555555555555';
const CONTENT_DIGEST = 'a'.repeat(64);
const FIXED_NOW = '2026-01-15T09:30:00.000Z';

function makeRequest(): PublishDraftPlanRequest {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'publish-plan-2026-01-15-001',
    businessDate: '2026-01-15',
    reason: 'publish approved draft quality plan',
    approvalRef: APPROVAL_ID,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      draft: { id: DRAFT_ID, expectedVersion: 3 },
      contentDigest: CONTENT_DIGEST,
      dependencySnapshotId: SNAPSHOT_ID,
      validationReportId: VALIDATION_ID,
      scopePolicyRevisionId: SCOPE_POLICY_ID,
      effectiveAt: '2026-01-15T08:00:00.000Z',
    },
  };
}

function setup(): { repo: InMemoryQualityPublishRepo; deps: PublishDraftPlanDeps } {
  const repo = new InMemoryQualityPublishRepo();
  repo.putDraft({
    id: DRAFT_ID,
    version: 3,
    status: 'draft',
    contentDigest: CONTENT_DIGEST,
    scopePolicyRevisionId: SCOPE_POLICY_ID,
    validationReportId: VALIDATION_ID,
  });
  repo.putValidationReport({
    id: VALIDATION_ID,
    draftId: DRAFT_ID,
    contentDigest: CONTENT_DIGEST,
    status: 'passed',
  });
  repo.putScopePolicyRevision({ id: SCOPE_POLICY_ID, active: true });
  repo.putDependencySnapshot({ id: SNAPSHOT_ID, draftId: DRAFT_ID });
  repo.putApproval({ id: APPROVAL_ID, draftId: DRAFT_ID, approved: true });

  return {
    repo,
    deps: { repo, now: () => new Date(FIXED_NOW) },
  };
}

function unwrap<T>(result: CommandResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected ok result, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function unwrapError<T>(result: CommandResult<T>): CommandError {
  if (result.ok) {
    throw new Error('expected error result');
  }
  return result.error;
}

describe('quality.publishDraftPlan', () => {
  it('publishes an approved draft and returns a completed receipt', async () => {
    const { repo, deps } = setup();

    const value = unwrap(await handlePublishDraftPlan(makeRequest(), deps));

    expect(value.status).toBe('completed');
    expect(value.receipt.commandCode).toBe('quality.publishDraftPlan');
    expect(value.receipt.resultKind).toBe('published');
    expect(value.receipt.replayed).toBe(false);
    expect(value.receipt.completedAt).toBe(FIXED_NOW);
    expect(value.receipt.affectedObjects).toHaveLength(2);
    expect(value.result.sourceDraftId).toBe(DRAFT_ID);

    const draft = await repo.getDraft(DRAFT_ID);
    expect(draft?.version).toBe(4);
    expect(draft?.status).toBe('published');
  });

  it('rejects malformed requests with a stable error code', async () => {
    const { deps } = setup();
    const base = makeRequest();
    const invalidRequest: unknown = {
      schemaVersion: base.schemaVersion,
      idempotencyKey: base.idempotencyKey,
      businessDate: base.businessDate,
      approvalRef: 'not-a-uuid',
      dependencySnapshotId: base.dependencySnapshotId,
      payload: base.payload,
    };

    const error = unwrapError(await handlePublishDraftPlan(invalidRequest, deps));

    expect(error.code).toBe('INVALID_REQUEST');
    expect(error.httpStatus).toBe(400);
  });

  it('replays the original receipt for a repeated idempotency key', async () => {
    const { repo, deps } = setup();
    const request = makeRequest();

    const first = unwrap(await handlePublishDraftPlan(request, deps));
    const second = unwrap(await handlePublishDraftPlan(request, deps));

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.replayed).toBe(true);
    expect(second.result.qualityPlanRevisionId).toBe(first.result.qualityPlanRevisionId);
    expect((await repo.getDraft(DRAFT_ID))?.version).toBe(4);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const { deps } = setup();
    const firstRequest = makeRequest();
    const conflictingRequest: PublishDraftPlanRequest = {
      ...makeRequest(),
      reason: 'a different reason for the same idempotency key',
    };

    unwrap(await handlePublishDraftPlan(firstRequest, deps));
    const error = unwrapError(await handlePublishDraftPlan(conflictingRequest, deps));

    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.httpStatus).toBe(409);
  });

  it('rejects stale expectedVersion with a version conflict', async () => {
    const { deps } = setup();
    const request = makeRequest();
    const staleRequest: PublishDraftPlanRequest = {
      ...request,
      payload: {
        ...request.payload,
        draft: { id: request.payload.draft.id, expectedVersion: 2 },
      },
    };

    const error = unwrapError(await handlePublishDraftPlan(staleRequest, deps));

    expect(error.code).toBe('VERSION_CONFLICT');
    expect(error.httpStatus).toBe(409);
  });
});
