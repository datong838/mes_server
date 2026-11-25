import { describe, expect, it } from 'vitest';

import {
  InMemoryIdempotencyStore,
  InMemorySiteDraftRepository,
  MasterSiteCreateDraftError,
  createMasterSiteCreateDraftHandler,
  type CreateDraftHandler,
  type MasterSiteCreateDraftResponse,
} from './master.site.createDraft.handler.js';

const FIXED_NOW = new Date('2024-05-01T12:00:00.000Z');
const TARGET_ID = '11111111-1111-4111-8111-111111111111';
const EVIDENCE_ID = '22222222-2222-4222-8222-222222222222';
const POLICY_ID = '33333333-3333-4333-8333-333333333333';
const APPROVAL_ID = '44444444-4444-4444-8444-444444444444';
const SNAPSHOT_ID = '55555555-5555-4555-8555-555555555555';

interface Harness {
  handler: CreateDraftHandler;
  idempotencyStore: InMemoryIdempotencyStore;
  draftRepository: InMemorySiteDraftRepository;
  generatedIds: string[];
}

function createHarness(): Harness {
  const generatedIds: string[] = [];
  let counter = 0;
  const idempotencyStore = new InMemoryIdempotencyStore();
  const draftRepository = new InMemorySiteDraftRepository();
  const handler = createMasterSiteCreateDraftHandler({
    now: () => new Date(FIXED_NOW.getTime()),
    newId: () => {
      counter += 1;
      const id = `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
      generatedIds.push(id);
      return id;
    },
    idempotencyStore,
    draftRepository,
  });
  return { handler, idempotencyStore, draftRepository, generatedIds };
}

function baseCommand(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-master-site-create-draft-001',
    businessDate: '2024-05-01',
    reason: '新建工厂主数据草稿',
    approvalRef: APPROVAL_ID,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      fields: { code: 'SITE-SH-01', name: '上海一厂', timezone: 'Asia/Shanghai' },
      sourceEvidenceRevisionIds: [EVIDENCE_ID],
      policyRevisionId: POLICY_ID,
    },
  };
}

function amendCommand(): Record<string, unknown> {
  const command = baseCommand();
  (command.payload as Record<string, unknown>).target = {
    id: TARGET_ID,
    expectedVersion: 3,
  };
  return command;
}

function expectErrorCode(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(MasterSiteCreateDraftError);
  expect((caught as MasterSiteCreateDraftError).code).toBe(code);
}

describe('master.site.createDraft handler', () => {
  it('正常路径：无 target 时生成 create 草稿并写回执', () => {
    const { handler, draftRepository, idempotencyStore, generatedIds } = createHarness();

    const response: MasterSiteCreateDraftResponse = handler(baseCommand());

    expect(response.status).toBe('completed');
    expect(response.result.changeKind).toBe('create');
    expect(response.result.draftVersion).toBe(1);
    expect(response.result.draftId).toBe(generatedIds[0]);

    expect(response.receipt.receiptId).toBe(generatedIds[1]);
    expect(response.receipt.commandCode).toBe('master.site.createDraft');
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.idempotencyKey).toBe('idem-master-site-create-draft-001');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-01T12:00:00.000Z');
    expect(response.receipt.affectedObjects).toEqual([
      { objectType: 'master.site.draft', objectId: response.result.draftId, version: 1 },
    ]);

    expect(draftRepository.size).toBe(1);
    expect(idempotencyStore.size).toBe(1);
    const stored = draftRepository.findById(response.result.draftId);
    expect(stored).not.toBeNull();
    expect(stored?.fields.code).toBe('SITE-SH-01');
    expect(stored?.policyRevisionId).toBe(POLICY_ID);
    expect(stored?.sourceEvidenceRevisionIds).toEqual([EVIDENCE_ID]);
  });

  it('正常路径：带 target 时按 expectedVersion 递增生成 amend 草稿', () => {
    const { handler, draftRepository } = createHarness();

    const response = handler(amendCommand());

    expect(response.result.changeKind).toBe('amend');
    expect(response.result.draftVersion).toBe(4);
    expect(response.receipt.affectedObjects[0]?.version).toBe(4);

    const stored = draftRepository.findById(response.result.draftId);
    expect(stored?.targetId).toBe(TARGET_ID);
    expect(stored?.expectedVersion).toBe(3);
    expect(stored?.changeKind).toBe('amend');
  });

  it('参数非法：版本、UUID、证据数组、未知字段、日历日与空原因均被拒绝', () => {
    const { handler, draftRepository, idempotencyStore } = createHarness();

    const wrongVersion = baseCommand();
    wrongVersion.schemaVersion = 'u21-core.2';
    expectErrorCode(() => handler(wrongVersion), 'INVALID_ARGUMENT');

    const missingKey = baseCommand();
    delete missingKey.idempotencyKey;
    expectErrorCode(() => handler(missingKey), 'INVALID_ARGUMENT');

    const emptyReason = baseCommand();
    emptyReason.reason = '';
    expectErrorCode(() => handler(emptyReason), 'INVALID_ARGUMENT');

    const badDate = baseCommand();
    badDate.businessDate = '2024-02-30';
    expectErrorCode(() => handler(badDate), 'INVALID_ARGUMENT');

    const badUuid = baseCommand();
    (badUuid.payload as Record<string, unknown>).policyRevisionId = 'not-a-uuid';
    expectErrorCode(() => handler(badUuid), 'INVALID_ARGUMENT');

    const emptyEvidence = baseCommand();
    (emptyEvidence.payload as Record<string, unknown>).sourceEvidenceRevisionIds = [];
    expectErrorCode(() => handler(emptyEvidence), 'INVALID_ARGUMENT');

    const unknownField = baseCommand();
    (unknownField.payload as Record<string, unknown>).fields = {
      code: 'SITE-SH-01',
      name: '上海一厂',
      timezone: 'Asia/Shanghai',
      extra: 'nope',
    };
    expectErrorCode(() => handler(unknownField), 'INVALID_ARGUMENT');

    const badTargetVersion = amendCommand();
    (badTargetVersion.payload as Record<string, unknown>).target = {
      id: TARGET_ID,
      expectedVersion: 0,
    };
    expectErrorCode(() => handler(badTargetVersion), 'INVALID_ARGUMENT');

    expectErrorCode(() => handler(null), 'INVALID_ARGUMENT');

    // 非法请求不得产生草稿或幂等记录
    expect(draftRepository.size).toBe(0);
    expect(idempotencyStore.size).toBe(0);
  });

  it('重复提交：同键同内容返回 replayed=true 且不重复落库', () => {
    const { handler, draftRepository, idempotencyStore, generatedIds } = createHarness();

    const first = handler(baseCommand());
    const second = handler(baseCommand());
    const third = handler(baseCommand());

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(third.receipt.replayed).toBe(true);

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(third.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftVersion).toBe(first.result.draftVersion);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);

    expect(draftRepository.size).toBe(1);
    expect(idempotencyStore.size).toBe(1);
    expect(generatedIds.length).toBe(2);
  });

  it('重复提交：同键不同内容触发 IDEMPOTENCY_CONFLICT 且不覆盖已有草稿', () => {
    const { handler, draftRepository, idempotencyStore } = createHarness();

    const first = handler(baseCommand());

    const conflicting = baseCommand();
    conflicting.reason = '同一幂等键但原因不同';
    expectErrorCode(() => handler(conflicting), 'IDEMPOTENCY_CONFLICT');

    const conflictingTarget = amendCommand();
    expectErrorCode(() => handler(conflictingTarget), 'IDEMPOTENCY_CONFLICT');

    expect(draftRepository.size).toBe(1);
    expect(idempotencyStore.size).toBe(1);

    const replay = handler(baseCommand());
    expect(replay.receipt.replayed).toBe(true);
    expect(replay.result.draftId).toBe(first.result.draftId);
  });
});
