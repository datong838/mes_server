import { describe, expect, it } from 'vitest';

import {
  InMemoryQualityCaseDraftRepo,
  QualityCaseError,
  createCreateDraftHandler,
  parseCreateDraftRequest,
  toOutcome,
  type CreateDraftResponse,
} from './quality.case.createDraft.handler.js';

const ID_PARTNER = '11111111-1111-4111-8111-111111111111';
const ID_ITEM = '22222222-2222-4222-8222-222222222222';
const ID_LOT = '33333333-3333-4333-8333-333333333333';
const ID_UOM = '44444444-4444-4444-8444-444444444444';
const ID_REVISION_A = '55555555-5555-4555-8555-555555555555';
const ID_REVISION_B = '66666666-6666-4666-8666-666666666666';
const ID_POLICY = '77777777-7777-4777-8777-777777777777';
const ID_APPROVAL = '88888888-8888-4888-8888-888888888888';
const ID_SNAPSHOT = '99999999-9999-4999-8999-999999999999';

const FIXED_NOW = '2024-05-01T08:00:00.000Z';

function validPayload(): Record<string, unknown> {
  return {
    partner: { id: ID_PARTNER, expectedVersion: 3 },
    item: { id: ID_ITEM, expectedVersion: 2 },
    lot: { id: ID_LOT, expectedVersion: 5 },
    reportedAt: '2024-05-01T07:30:00.000+08:00',
    totalQuantity: { value: '120.5', uomId: ID_UOM },
    defectQuantity: { value: '3.5', uomId: ID_UOM },
    description: '客户反馈外观划伤，要求建立投诉草稿',
    evidenceRevisionIds: [ID_REVISION_A, ID_REVISION_B],
    draftPolicyRevisionId: ID_POLICY,
  };
}

function validRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-create-draft-001',
    businessDate: '2024-05-01',
    reason: '客户投诉批次外观不良，需要立案',
    approvalRef: ID_APPROVAL,
    dependencySnapshotId: ID_SNAPSHOT,
    payload: validPayload(),
  };
}

interface TestRig {
  readonly handler: (raw: unknown) => CreateDraftResponse;
  readonly repo: InMemoryQualityCaseDraftRepo;
}

function makeRig(): TestRig {
  const repo = new InMemoryQualityCaseDraftRepo();
  let sequence = 0;
  const handler = createCreateDraftHandler({
    repo,
    now: () => new Date(FIXED_NOW),
    newId: () => {
      sequence += 1;
      return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, '0')}`;
    },
  });
  return { handler, repo };
}

function expectInvalid(run: () => unknown, field: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(QualityCaseError);
  const qualityError = caught as QualityCaseError;
  expect(qualityError.code).toBe('INVALID_ARGUMENT');
  expect(qualityError.field).toBe(field);
}

describe('quality.case.createDraft', () => {
  it('正常路径：返回 completed 回执与 draft 结果', () => {
    const { handler, repo } = makeRig();

    const response = handler(validRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('quality.case.createDraft');
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe('idem-create-draft-001');
    expect(response.receipt.completedAt).toBe(FIXED_NOW);
    expect(response.receipt.receiptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.result.state).toBe('draft');
    expect(response.result.draftVersion).toBe(1);
    expect(response.receipt.affectedObjects).toHaveLength(1);
    expect(response.receipt.affectedObjects[0]).toEqual({
      objectType: 'quality.case',
      objectId: response.result.draftId,
      version: 1,
    });

    // additionalProperties: false —— 响应不得携带契约外字段
    expect(Object.keys(response).sort()).toEqual(['receipt', 'result', 'status']);
    expect(Object.keys(response.receipt).sort()).toEqual([
      'affectedObjects',
      'commandCode',
      'completedAt',
      'idempotencyKey',
      'receiptId',
      'replayed',
      'resultKind',
    ]);
    expect(Object.keys(response.result).sort()).toEqual(['draftId', 'draftVersion', 'state']);

    expect(repo.draftCount).toBe(1);
    expect(repo.resultCount).toBe(1);
  });

  it('参数非法：缺少 reason 时抛出 INVALID_ARGUMENT', () => {
    const { handler } = makeRig();
    const request = validRequest();
    delete request['reason'];

    expectInvalid(() => handler(request), '$.reason');
  });

  it('参数非法：请求/载荷中的未声明字段被拒绝', () => {
    const { handler } = makeRig();

    const rootExtra = validRequest();
    rootExtra['unexpectedField'] = true;
    expectInvalid(() => handler(rootExtra), '$.unexpectedField');

    const payloadExtra = validRequest();
    const payload = payloadExtra['payload'] as Record<string, unknown>;
    payload['unexpectedField'] = true;
    expectInvalid(() => handler(payloadExtra), 'payload.unexpectedField');

    const badVersion = validRequest();
    badVersion['schemaVersion'] = 'u21-core.2';
    expectInvalid(() => handler(badVersion), '$.schemaVersion');
  });

  it('参数非法：数量必须严格大于 0 且缺陷量不得超过总量', () => {
    const { handler } = makeRig();

    const zeroTotal = validRequest();
    (zeroTotal['payload'] as Record<string, unknown>)['totalQuantity'] = { value: '0.000000', uomId: ID_UOM };
    expectInvalid(() => handler(zeroTotal), 'payload.totalQuantity.value');

    const tooMuchDefect = validRequest();
    (tooMuchDefect['payload'] as Record<string, unknown>)['defectQuantity'] = { value: '120.500001', uomId: ID_UOM };
    expectInvalid(() => handler(tooMuchDefect), 'payload.defectQuantity.value');

    const badUom = validRequest();
    (badUom['payload'] as Record<string, unknown>)['defectQuantity'] = {
      value: '1',
      uomId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    };
    expectInvalid(() => handler(badUom), 'payload.defectQuantity.uomId');
  });

  it('参数非法：reportedAt 必须是带时区的 date-time，businessDate 必须是真实日历日', () => {
    const badTime = validRequest();
    (badTime['payload'] as Record<string, unknown>)['reportedAt'] = '2024-05-01 07:30:00';
    expectInvalid(() => parseCreateDraftRequest(badTime), 'payload.reportedAt');

    const badDate = validRequest();
    badDate['businessDate'] = '2024-02-30';
    expectInvalid(() => parseCreateDraftRequest(badDate), '$.businessDate');

    const emptyEvidence = validRequest();
    (emptyEvidence['payload'] as Record<string, unknown>)['evidenceRevisionIds'] = [];
    expectInvalid(() => parseCreateDraftRequest(emptyEvidence), 'payload.evidenceRevisionIds');
  });

  it('重复提交：同幂等键同载荷返回 replayed=true 且不新建草稿', () => {
    const { handler, repo } = makeRig();

    const first = handler(validRequest());
    const second = handler(validRequest());

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result).toEqual(first.result);

    expect(repo.draftCount).toBe(1);
    expect(repo.resultCount).toBe(1);
  });

  it('重复提交：同幂等键不同载荷抛出 IDEMPOTENCY_KEY_REUSED', () => {
    const { handler, repo } = makeRig();

    handler(validRequest());

    const conflicting = validRequest();
    conflicting['reason'] = '另一个完全不同的原因';

    let caught: unknown;
    try {
      handler(conflicting);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(QualityCaseError);
    expect((caught as QualityCaseError).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(repo.draftCount).toBe(1);
  });

  it('边界适配：toOutcome 把校验失败映射为错误码对象，成功则返回响应', () => {
    const { handler } = makeRig();

    const missingPayload = validRequest();
    delete missingPayload['payload'];

    const failure = toOutcome(() => handler(missingPayload));
    expect(failure.ok).toBe(false);
    if (!failure.ok) {
      expect(failure.error.code).toBe('INVALID_ARGUMENT');
      expect(failure.error.field).toBe('$.payload');
    }

    const success = toOutcome(() => handler(validRequest()));
    expect(success.ok).toBe(true);
    if (success.ok) {
      expect(success.response.status).toBe('completed');
      expect(success.response.result.state).toBe('draft');
    }
  });
});
