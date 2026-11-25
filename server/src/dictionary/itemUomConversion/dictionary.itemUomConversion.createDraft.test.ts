import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  InMemoryCreateDraftStore,
  SEED_EVIDENCE_REVISION_IDS,
  SEED_POLICY_REVISION_ID,
  createCreateDraftHandler,
  type CreateDraftHandlerResult,
} from './dictionary.itemUomConversion.createDraft.handler.js';

const ITEM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FROM_UOM_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TO_UOM_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const APPROVAL_REF = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SNAPSHOT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const DRAFT_ID = '11111111-1111-4111-8111-111111111111';
const RECEIPT_ID = '22222222-2222-4222-8222-222222222222';
const FIXED_NOW = '2024-05-06T07:08:09.123Z';

type Json = Record<string, unknown>;

interface RequestOverrides {
  readonly root?: Json;
  readonly payload?: Json;
}

function validRequest(overrides: RequestOverrides = {}): Json {
  const payload: Json = {
    item: { id: ITEM_ID, expectedVersion: 3 },
    fromUom: { id: FROM_UOM_ID, expectedVersion: 1 },
    toUom: { id: TO_UOM_ID, expectedVersion: 1 },
    factor: '12.500000',
    basis: 'measured',
    validFrom: '2024-05-01',
    validTo: '2025-05-01',
    basisEvidenceRevisionIds: [SEED_EVIDENCE_REVISION_IDS[0]],
    sourcePolicyRevisionId: SEED_POLICY_REVISION_ID,
    ...(overrides.payload ?? {}),
  };

  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-create-draft-0001',
    businessDate: '2024-05-06',
    reason: '新增采购单位到库存单位的换算定义',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: SNAPSHOT_ID,
    ...(overrides.root ?? {}),
    payload,
  };
}

function buildHandler(overrides: Parameters<typeof createCreateDraftHandler>[0] = {}) {
  const store = overrides.store ?? new InMemoryCreateDraftStore();
  const handler = createCreateDraftHandler({
    store,
    now: () => new Date(FIXED_NOW),
    newDraftId: () => DRAFT_ID,
    newReceiptId: () => RECEIPT_ID,
    ...overrides,
  });
  return { handler, store };
}

function expectSuccess(result: CreateDraftHandlerResult): Extract<CreateDraftHandlerResult, { ok: true }> {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  }
  return result;
}

function expectFailure(result: CreateDraftHandlerResult): Extract<CreateDraftHandlerResult, { ok: false }> {
  if (result.ok) {
    throw new Error(`expected failure, got success: ${JSON.stringify(result.body)}`);
  }
  return result;
}

describe('dictionary.itemUomConversion.createDraft', () => {
  it('创建草稿并返回 completed 回执（正常路径）', () => {
    const { handler, store } = buildHandler();

    const result = expectSuccess(handler(validRequest()));

    expect(result.status).toBe(201);
    expect(result.body.status).toBe('completed');
    expect(result.body.receipt.commandCode).toBe(COMMAND_CODE);
    expect(result.body.receipt.resultKind).toBe('draft');
    expect(result.body.receipt.receiptId).toBe(RECEIPT_ID);
    expect(result.body.receipt.idempotencyKey).toBe('idem-create-draft-0001');
    expect(result.body.receipt.completedAt).toBe(FIXED_NOW);
    expect(result.body.receipt.replayed).toBe(false);
    expect(result.body.receipt.affectedObjects).toEqual([
      { objectType: 'dictionary.itemUomConversion', objectId: DRAFT_ID, version: 1 },
    ]);
    expect(result.body.result).toEqual({ draftId: DRAFT_ID, draftVersion: 1 });

    const draft = store.findDraft(DRAFT_ID);
    expect(draft).toBeDefined();
    expect(draft?.status).toBe('draft');
    expect(draft?.payload.factor).toBe('12.500000');
    expect(draft?.payload.basis).toBe('measured');
    expect(draft?.businessDate).toBe('2024-05-06');
    expect(store.listDrafts()).toHaveLength(1);
  });

  it('同一命令重复提交时复用回执，不产生第二份草稿（幂等）', () => {
    const { handler, store } = buildHandler();
    const request = validRequest();

    const first = expectSuccess(handler(request));
    const second = expectSuccess(handler(validRequest()));

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.receipt.replayed).toBe(true);
    expect(second.body.receipt.receiptId).toBe(first.body.receipt.receiptId);
    expect(second.body.receipt.completedAt).toBe(first.body.receipt.completedAt);
    expect(second.body.result).toEqual(first.body.result);
    expect(store.listDrafts()).toHaveLength(1);
  });

  it('同一 idempotencyKey 携带不同载荷时判定幂等冲突', () => {
    const { handler, store } = buildHandler();

    expectSuccess(handler(validRequest()));
    const conflict = expectFailure(
      handler(validRequest({ root: { reason: '换了原因的重复提交' } })),
    );

    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.body.details.join(' ')).toContain('idempotencyKey');
    expect(store.listDrafts()).toHaveLength(1);
  });

  it('参数非法时返回 VALIDATION_ERROR 且不落库', () => {
    const { handler, store } = buildHandler();

    const missingReason = expectFailure(handler(validRequest({ root: { reason: '' } })));
    expect(missingReason.status).toBe(400);
    expect(missingReason.body.code).toBe('VALIDATION_ERROR');
    expect(missingReason.body.details.join(' ')).toContain('$.reason');

    const zeroFactor = expectFailure(handler(validRequest({ payload: { factor: '0' } })));
    expect(zeroFactor.status).toBe(400);
    expect(zeroFactor.body.code).toBe('VALIDATION_ERROR');
    expect(zeroFactor.body.details.join(' ')).toContain('$.payload.factor');

    const badBasis = expectFailure(handler(validRequest({ payload: { basis: 'guess' } })));
    expect(badBasis.body.code).toBe('VALIDATION_ERROR');

    const badUuid = expectFailure(
      handler(validRequest({ payload: { item: { id: 'not-a-uuid', expectedVersion: 1 } } })),
    );
    expect(badUuid.body.details.join(' ')).toContain('$.payload.item.id');

    const reversedRange = expectFailure(
      handler(validRequest({ payload: { validFrom: '2025-05-02', validTo: '2025-05-01' } })),
    );
    expect(reversedRange.body.details.join(' ')).toContain('$.payload.validTo');

    const emptyEvidence = expectFailure(
      handler(validRequest({ payload: { basisEvidenceRevisionIds: [] } })),
    );
    expect(emptyEvidence.body.details.join(' ')).toContain('$.payload.basisEvidenceRevisionIds');

    const extraRootKey = expectFailure(handler(validRequest({ root: { unexpected: true } })));
    expect(extraRootKey.body.code).toBe('VALIDATION_ERROR');
    expect(extraRootKey.body.details.join(' ')).toContain('additional property');

    const extraPayloadKey = expectFailure(handler(validRequest({ payload: { extra: 1 } })));
    expect(extraPayloadKey.body.details.join(' ')).toContain('additional property');

    const notAnObject = expectFailure(handler(null));
    expect(notAnObject.status).toBe(400);
    expect(notAnObject.body.code).toBe('VALIDATION_ERROR');

    expect(store.listDrafts()).toHaveLength(0);
  });

  it('引用不存在的策略修订或不可访问的证据修订时拒绝创建', () => {
    const unknownPolicy = buildHandler({ knownPolicyRevisionIds: new Set<string>() });
    const policyFailure = expectFailure(unknownPolicy.handler(validRequest()));
    expect(policyFailure.status).toBe(422);
    expect(policyFailure.body.code).toBe('POLICY_REVISION_NOT_FOUND');
    expect(unknownPolicy.store.listDrafts()).toHaveLength(0);

    const unknownEvidence = buildHandler({ accessibleEvidenceRevisionIds: new Set<string>() });
    const evidenceFailure = expectFailure(unknownEvidence.handler(validRequest()));
    expect(evidenceFailure.status).toBe(422);
    expect(evidenceFailure.body.code).toBe('EVIDENCE_NOT_ACCESSIBLE');
    expect(evidenceFailure.body.details.join(' ')).toContain(SEED_EVIDENCE_REVISION_IDS[0]);
    expect(unknownEvidence.store.listDrafts()).toHaveLength(0);
  });
});
