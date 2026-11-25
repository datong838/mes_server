import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  CommandError,
  InMemoryWarehouseDraftRepo,
  handleMasterWarehouseCreateDraft,
  type CreateDraftHandlerDeps,
} from './master.warehouse.createDraft.handler.js';

const SITE_ID = '11111111-1111-4111-8111-111111111111';
const POLICY_ID = '22222222-2222-4222-8222-222222222222';
const EVIDENCE_ID = '33333333-3333-4333-8333-333333333333';
const TARGET_ID = '44444444-4444-4444-8444-444444444444';
const APPROVAL_ID = '55555555-5555-4555-8555-555555555555';

const FIXED_COMPLETED_AT = '2024-05-06T08:30:00.000Z';

function idFactory(tag: string): () => string {
  let seq = 0;
  return () => {
    seq += 1;
    const head = tag.padEnd(8, '0').slice(0, 8);
    return `${head}-0000-4000-8000-${seq.toString(16).padStart(12, '0')}`;
  };
}

interface TestDeps {
  repo: InMemoryWarehouseDraftRepo;
  now: () => Date;
  newId: () => string;
}

function makeDeps(): TestDeps {
  return {
    repo: new InMemoryWarehouseDraftRepo(),
    now: () => new Date(FIXED_COMPLETED_AT),
    newId: idFactory('a'),
  };
}

function baseRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'wh-create-0001',
    businessDate: '2024-05-06',
    reason: '新建成品仓库以承载 2024 年产能扩张',
    payload: {
      fields: {
        siteId: { id: SITE_ID, expectedVersion: 2 },
        code: 'WH-FG-01',
        name: '成品仓一号',
        warehouseKind: 'finished',
      },
      sourceEvidenceRevisionIds: [EVIDENCE_ID],
      policyRevisionId: POLICY_ID,
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe('master.warehouse.createDraft', () => {
  it('正常路径：创建仓库草稿并返回 completed 回执与 draft 结果', async () => {
    const deps = makeDeps();
    const request = baseRequest();
    request['approvalRef'] = APPROVAL_ID;

    const response = await handleMasterWarehouseCreateDraft(request, deps as CreateDraftHandlerDeps);

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.idempotencyKey).toBe('wh-create-0001');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe(FIXED_COMPLETED_AT);
    expect(response.result.changeKind).toBe('create');
    expect(response.result.draftVersion).toBe(1);
    expect(response.receipt.affectedObjects).toEqual([
      { objectType: 'master.warehouse.draft', objectId: response.result.draftId, version: 1 },
    ]);

    const stored = await deps.repo.findDraft(response.result.draftId);
    expect(stored).toBeDefined();
    expect(stored?.fields.code).toBe('WH-FG-01');
    expect(stored?.fields.name).toBe('成品仓一号');
    expect(stored?.fields.warehouseKind).toBe('finished');
    expect(stored?.fields.siteId).toEqual({ id: SITE_ID, expectedVersion: 2 });
    expect(stored?.businessDate).toBe('2024-05-06');
    expect(stored?.sourceEvidenceRevisionIds).toEqual([EVIDENCE_ID]);
    expect(stored?.policyRevisionId).toBe(POLICY_ID);
    expect(stored?.approvalRef).toBe(APPROVAL_ID);
    expect(stored?.target).toBeUndefined();
  });

  it('正常路径：携带 target 时 changeKind 为 amend', async () => {
    const deps = makeDeps();
    const request = baseRequest();
    asRecord(request['payload'])['target'] = { id: TARGET_ID, expectedVersion: 7 };

    const response = await handleMasterWarehouseCreateDraft(request, deps as CreateDraftHandlerDeps);

    expect(response.result.changeKind).toBe('amend');
    const stored = await deps.repo.findDraft(response.result.draftId);
    expect(stored?.target).toEqual({ id: TARGET_ID, expectedVersion: 7 });
  });

  it('参数非法：缺少 reason 时抛出 INVALID_ARGUMENT 并给出字段路径', async () => {
    const deps = makeDeps();
    const request = baseRequest();
    delete request['reason'];

    const error = await captureError(
      handleMasterWarehouseCreateDraft(request, deps as CreateDraftHandlerDeps),
    );

    expect(error).toBeInstanceOf(CommandError);
    const commandError = error as CommandError;
    expect(commandError.code).toBe('INVALID_ARGUMENT');
    expect(commandError.issues.map((issue) => issue.path)).toContain('$.reason');
    expect(await deps.repo.findCommand('wh-create-0001')).toBeUndefined();
  });

  it('参数非法：warehouseKind 不在枚举内被拒绝', async () => {
    const deps = makeDeps();
    const request = baseRequest();
    asRecord(asRecord(request['payload'])['fields'])['warehouseKind'] = 'vault';

    const error = await captureError(
      handleMasterWarehouseCreateDraft(request, deps as CreateDraftHandlerDeps),
    );

    expect(error).toBeInstanceOf(CommandError);
    const commandError = error as CommandError;
    expect(commandError.code).toBe('INVALID_ARGUMENT');
    expect(commandError.issues.map((issue) => issue.path)).toContain(
      '$.payload.fields.warehouseKind',
    );
  });

  it('参数非法：未知属性与非法日历日期都被拒绝', async () => {
    const deps = makeDeps();
    const request = baseRequest();
    request['tenantId'] = 'should-not-be-here';
    request['businessDate'] = '2024-02-30';

    const error = await captureError(
      handleMasterWarehouseCreateDraft(request, deps as CreateDraftHandlerDeps),
    );

    expect(error).toBeInstanceOf(CommandError);
    const commandError = error as CommandError;
    expect(commandError.code).toBe('INVALID_ARGUMENT');
    const paths = commandError.issues.map((issue) => issue.path);
    expect(paths).toContain('$.tenantId');
    expect(paths).toContain('$.businessDate');
  });

  it('参数非法：非对象请求体被拒绝', async () => {
    const deps = makeDeps();

    await expect(
      handleMasterWarehouseCreateDraft(null, deps as CreateDraftHandlerDeps),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      handleMasterWarehouseCreateDraft([], deps as CreateDraftHandlerDeps),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('重复提交：相同 idempotencyKey 与相同请求返回 replayed 回执且不产生新草稿', async () => {
    const deps = makeDeps();

    const first = await handleMasterWarehouseCreateDraft(baseRequest(), deps as CreateDraftHandlerDeps);
    const second = await handleMasterWarehouseCreateDraft(baseRequest(), deps as CreateDraftHandlerDeps);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.changeKind).toBe(first.result.changeKind);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    // 回放不得改写首次回执
    expect(first.receipt.replayed).toBe(false);

    const stored = await deps.repo.findDraft(second.result.draftId);
    expect(stored?.draftId).toBe(first.result.draftId);
  });

  it('重复提交：相同 idempotencyKey 但请求体不同抛出 IDEMPOTENCY_CONFLICT', async () => {
    const deps = makeDeps();
    await handleMasterWarehouseCreateDraft(baseRequest(), deps as CreateDraftHandlerDeps);

    const conflicting = baseRequest();
    conflicting['reason'] = '完全不同的变更原因';

    const error = await captureError(
      handleMasterWarehouseCreateDraft(conflicting, deps as CreateDraftHandlerDeps),
    );

    expect(error).toBeInstanceOf(CommandError);
    expect((error as CommandError).code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
