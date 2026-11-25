import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryMasterItemDraftRepo,
  SCHEMA_VERSION,
  createCreateDraftItemHandler,
} from './master.item.createDraft.handler.js';
import type {
  CommandContext,
  CreateDraftRequest,
  HandleResult,
} from './master.item.createDraft.handler.js';

const TENANT = 'tenant-alpha';
const OTHER_TENANT = 'tenant-beta';
const UOM_ID = '11111111-1111-4111-8111-111111111111';
const POLICY_ID = '22222222-2222-4222-8222-222222222222';
const EVIDENCE_ID = '33333333-3333-4333-8333-333333333333';
const APPROVAL_ID = '44444444-4444-4444-8444-444444444444';
const SNAPSHOT_ID = '55555555-5555-4555-8555-555555555555';
const ITEM_ID = '66666666-6666-4666-8666-666666666666';

const CTX: CommandContext = { tenantId: TENANT, actorId: 'user-1', traceId: 'trace-1' };

function sequenceIds(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
  };
}

function setup(): {
  repo: InMemoryMasterItemDraftRepo;
  handle: ReturnType<typeof createCreateDraftItemHandler>;
} {
  const repo = new InMemoryMasterItemDraftRepo();
  const handle = createCreateDraftItemHandler({
    repo,
    clock: () => new Date('2024-05-01T09:00:00.000Z'),
    newId: sequenceIds(),
  });
  return { repo, handle };
}

function validRequest(): CreateDraftRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-0001',
    businessDate: '2024-05-01',
    reason: '首建物料草稿',
    approvalRef: APPROVAL_ID,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      fields: {
        code: 'ITEM-0001',
        name: '冷轧钢卷',
        itemKind: 'raw',
        categoryCode: 'METAL',
        primaryUomId: { id: UOM_ID, expectedVersion: 2 },
        trackingMode: 'lot',
      },
      sourceEvidenceRevisionIds: [EVIDENCE_ID],
      policyRevisionId: POLICY_ID,
    },
  };
}

function clone(): CreateDraftRequest {
  return JSON.parse(JSON.stringify(validRequest())) as CreateDraftRequest;
}

function expectOk(result: HandleResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected success but got ${JSON.stringify(result.body)}`);
  }
  return result;
}

function expectFailure(result: HandleResult, httpStatus: number, code: string): void {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error('expected failure but the command succeeded');
  }
  expect(result.httpStatus).toBe(httpStatus);
  expect(result.body.error.code).toBe(code);
}

describe('master.item.createDraft', () => {
  it('creates a draft for the happy path and returns a completed receipt', () => {
    const { repo, handle } = setup();

    const result = expectOk(handle(validRequest(), CTX));

    expect(result.httpStatus).toBe(200);
    expect(result.body.status).toBe('completed');
    expect(result.body.receipt.commandCode).toBe(COMMAND_CODE);
    expect(result.body.receipt.resultKind).toBe('draft');
    expect(result.body.receipt.idempotencyKey).toBe('idem-0001');
    expect(result.body.receipt.replayed).toBe(false);
    expect(result.body.receipt.receiptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(result.body.receipt.completedAt).toBe('2024-05-01T09:00:00.000Z');
    expect(result.body.receipt.affectedObjects).toHaveLength(1);
    expect(result.body.receipt.affectedObjects[0]?.objectId).toBe(result.body.result.draftId);
    expect(result.body.receipt.affectedObjects[0]?.version).toBe(1);
    expect(result.body.result.changeKind).toBe('create');
    expect(result.body.result.draftVersion).toBe(1);
    expect(repo.countDrafts(TENANT)).toBe(1);
    expect(repo.findDraft(TENANT, result.body.result.draftId)?.itemCode).toBe('ITEM-0001');
  });

  it('rejects malformed requests with VALIDATION_ERROR', () => {
    const { handle } = setup();

    const missingReason = clone() as unknown as Record<string, unknown>;
    delete missingReason['reason'];
    expectFailure(handle(missingReason, CTX), 400, 'VALIDATION_ERROR');

    const unknownProperty = { ...clone(), rogueField: 'x' } as unknown as Record<string, unknown>;
    expectFailure(handle(unknownProperty, CTX), 400, 'VALIDATION_ERROR');

    const badUuid = clone();
    badUuid.payload.fields.primaryUomId.id = 'not-a-uuid';
    expectFailure(handle(badUuid, CTX), 400, 'VALIDATION_ERROR');

    const badDate = clone();
    badDate.businessDate = '2024-13-45';
    expectFailure(handle(badDate, CTX), 400, 'VALIDATION_ERROR');

    const emptyEvidence = clone();
    emptyEvidence.payload.sourceEvidenceRevisionIds = [];
    expectFailure(handle(emptyEvidence, CTX), 400, 'VALIDATION_ERROR');

    const badItemKind = clone();
    badItemKind.payload.fields.itemKind = 'unknown-kind' as unknown as CreateDraftRequest['payload']['fields']['itemKind'];
    expectFailure(handle(badItemKind, CTX), 400, 'VALIDATION_ERROR');

    expectFailure(handle('not-an-object', CTX), 400, 'VALIDATION_ERROR');
  });

  it('replays a duplicate submission idempotently without creating a second draft', () => {
    const { repo, handle } = setup();

    const first = expectOk(handle(validRequest(), CTX));
    const second = expectOk(handle(validRequest(), CTX));

    expect(second.body.receipt.replayed).toBe(true);
    expect(second.body.receipt.receiptId).toBe(first.body.receipt.receiptId);
    expect(second.body.result.draftId).toBe(first.body.result.draftId);
    expect(second.body.result.draftVersion).toBe(first.body.result.draftVersion);
    expect(second.body.receipt.completedAt).toBe(first.body.receipt.completedAt);
    expect(repo.countDrafts(TENANT)).toBe(1);
  });

  it('rejects a reused idempotency key when the payload differs', () => {
    const { repo, handle } = setup();

    expectOk(handle(validRequest(), CTX));

    const conflicting = clone();
    conflicting.reason = '另一个完全不同的原因';
    expectFailure(handle(conflicting, CTX), 409, 'IDEMPOTENCY_KEY_REUSED');

    expect(repo.countDrafts(TENANT)).toBe(1);
  });

  it('requires an authenticated tenant context', () => {
    const { handle } = setup();

    expectFailure(handle(validRequest(), undefined), 401, 'UNAUTHENTICATED');
    expectFailure(handle(validRequest(), { tenantId: '   ' }), 401, 'UNAUTHENTICATED');
  });

  it('creates an amend draft when the target version matches', () => {
    const { repo, handle } = setup();
    repo.putItem(TENANT, ITEM_ID, 3);

    const request = clone();
    request.payload.target = { id: ITEM_ID, expectedVersion: 3 };

    const result = expectOk(handle(request, CTX));
    expect(result.body.result.changeKind).toBe('amend');
    expect(result.body.result.draftVersion).toBe(1);
  });

  it('rejects stale or unknown targets', () => {
    const { repo, handle } = setup();
    repo.putItem(TENANT, ITEM_ID, 5);

    const stale = clone();
    stale.payload.target = { id: ITEM_ID, expectedVersion: 3 };
    expectFailure(handle(stale, CTX), 409, 'VERSION_CONFLICT');

    const unknownTarget = clone();
    unknownTarget.payload.target = { id: UOM_ID, expectedVersion: 1 };
    expectFailure(handle(unknownTarget, CTX), 404, 'TARGET_NOT_FOUND');
  });

  it('isolates idempotency keys per tenant', () => {
    const { repo, handle } = setup();

    const alpha = expectOk(handle(validRequest(), CTX));
    const beta = expectOk(handle(validRequest(), { tenantId: OTHER_TENANT, actorId: 'user-2' }));

    expect(beta.body.receipt.replayed).toBe(false);
    expect(beta.body.result.draftId).not.toBe(alpha.body.result.draftId);
    expect(repo.countDrafts(TENANT)).toBe(1);
    expect(repo.countDrafts(OTHER_TENANT)).toBe(1);
  });
});
