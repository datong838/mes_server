import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  DRAFT_OBJECT_TYPE,
  InMemoryEquipmentDraftRepository,
  createEquipmentDraftHandler,
  type CommandContext,
  type CommandOutcome,
  type CreateDraftHandler,
  type CreateDraftSuccess,
} from './master.equipment.createDraft.handler.js';

const TENANT_ID = 'tenant-0001';
const ACTOR_ID = 'actor-0001';
const CTX: CommandContext = { tenantId: TENANT_ID, actorId: ACTOR_ID };

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function baseRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'eq-draft-0001',
    businessDate: '2025-03-04',
    reason: '新设备入册',
    approvalRef: uuid(1),
    dependencySnapshotId: uuid(2),
    payload: {
      fields: {
        siteId: { id: uuid(3), expectedVersion: 2 },
        departmentId: { id: uuid(4), expectedVersion: 1 },
        code: 'EQ-PRESS-001',
        name: '400T 冲压机',
        equipmentKind: 'press',
        capacityPerHour: '120.5',
        capacityUomId: { id: uuid(5), expectedVersion: 1 },
        maxBilletLengthMm: '6000',
      },
    },
  };
}

interface Harness {
  readonly repository: InMemoryEquipmentDraftRepository;
  readonly handler: CreateDraftHandler;
}

function harness(): Harness {
  const repository = new InMemoryEquipmentDraftRepository();
  let seq = 1000;
  const handler = createEquipmentDraftHandler({
    repository,
    now: () => new Date('2025-03-04T08:30:00.000Z'),
    newId: () => {
      seq += 1;
      return uuid(seq);
    },
  });
  return { repository, handler };
}

function expectSuccess(outcome: CommandOutcome): CreateDraftSuccess {
  if (!outcome.ok) {
    throw new Error(`expected success but got ${outcome.error.code}: ${outcome.error.message}`);
  }
  return outcome.response;
}

function expectFailure(outcome: CommandOutcome): { code: string; paths: string[] } {
  if (outcome.ok) {
    throw new Error('expected failure but command succeeded');
  }
  return {
    code: outcome.error.code,
    paths: (outcome.error.issues ?? []).map((issue) => issue.path),
  };
}

describe('master.equipment.createDraft', () => {
  it('正常路径：建立 create 草稿并返回 completed 回执', async () => {
    const { repository, handler } = harness();

    const response = expectSuccess(await handler(CTX, baseRequest()));

    expect(response.status).toBe('completed');
    expect(response.result.changeKind).toBe('create');
    expect(response.result.draftVersion).toBe(1);
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe('eq-draft-0001');
    expect(response.receipt.completedAt).toBe('2025-03-04T08:30:00.000Z');
    expect(response.receipt.completedAt).toMatch(/(?:Z|[+-][0-9]{2}:[0-9]{2})$/);
    expect(response.receipt.affectedObjects).toEqual([
      {
        objectType: DRAFT_OBJECT_TYPE,
        objectId: response.result.draftId,
        version: response.result.draftVersion,
      },
    ]);

    const stored = await repository.findDraft(TENANT_ID, response.result.draftId);
    expect(stored).toBeDefined();
    expect(stored?.fields.code).toBe('EQ-PRESS-001');
    expect(stored?.businessDate).toBe('2025-03-04');
    expect(repository.listDrafts(TENANT_ID)).toHaveLength(1);
  });

  it('参数非法：缺必填、非法枚举、非法日期、非法小数、未知字段均返回 VALIDATION_ERROR', async () => {
    const { handler } = harness();

    const missingName = baseRequest();
    const missingPayload = missingName['payload'] as Record<string, unknown>;
    const missingFields = missingPayload['fields'] as Record<string, unknown>;
    delete missingFields['name'];
    const missingOutcome = expectFailure(await handler(CTX, missingName));
    expect(missingOutcome.code).toBe('VALIDATION_ERROR');
    expect(missingOutcome.paths).toContain('$.payload.fields.name');

    const badEnum = baseRequest();
    const badEnumPayload = badEnum['payload'] as Record<string, unknown>;
    const badEnumFields = badEnumPayload['fields'] as Record<string, unknown>;
    badEnumFields['equipmentKind'] = 'robot';
    const badEnumOutcome = expectFailure(await handler(CTX, badEnum));
    expect(badEnumOutcome.code).toBe('VALIDATION_ERROR');
    expect(badEnumOutcome.paths).toContain('$.payload.fields.equipmentKind');

    const badDate = baseRequest();
    badDate['businessDate'] = '2025-02-30';
    const badDateOutcome = expectFailure(await handler(CTX, badDate));
    expect(badDateOutcome.code).toBe('VALIDATION_ERROR');
    expect(badDateOutcome.paths).toContain('$.businessDate');

    const badDecimal = baseRequest();
    const badDecimalPayload = badDecimal['payload'] as Record<string, unknown>;
    const badDecimalFields = badDecimalPayload['fields'] as Record<string, unknown>;
    badDecimalFields['capacityPerHour'] = '01.5';
    const badDecimalOutcome = expectFailure(await handler(CTX, badDecimal));
    expect(badDecimalOutcome.code).toBe('VALIDATION_ERROR');
    expect(badDecimalOutcome.paths).toContain('$.payload.fields.capacityPerHour');

    const unknownKey = baseRequest();
    unknownKey['tenantId'] = 'client-claimed-tenant';
    const unknownOutcome = expectFailure(await handler(CTX, unknownKey));
    expect(unknownOutcome.code).toBe('VALIDATION_ERROR');
    expect(unknownOutcome.paths).toContain('$.tenantId');

    const emptyKey = baseRequest();
    emptyKey['idempotencyKey'] = '';
    const emptyKeyOutcome = expectFailure(await handler(CTX, emptyKey));
    expect(emptyKeyOutcome.code).toBe('VALIDATION_ERROR');
    expect(emptyKeyOutcome.paths).toContain('$.idempotencyKey');

    expect(await handler(CTX, null)).toMatchObject({ ok: false });
  });

  it('重复提交：相同幂等键与相同请求体返回同一回执且 replayed=true', async () => {
    const { repository, handler } = harness();

    const first = expectSuccess(await handler(CTX, baseRequest()));
    const second = expectSuccess(await handler(CTX, baseRequest()));
    const third = expectSuccess(await handler(CTX, baseRequest()));

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(third.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(third.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result).toEqual(first.result);
    expect(third.result).toEqual(first.result);
    expect(repository.listDrafts(TENANT_ID)).toHaveLength(1);
  });

  it('幂等冲突：相同幂等键不同请求体返回 IDEMPOTENCY_CONFLICT', async () => {
    const { repository, handler } = harness();

    expectSuccess(await handler(CTX, baseRequest()));

    const conflicting = baseRequest();
    const payload = conflicting['payload'] as Record<string, unknown>;
    const fields = payload['fields'] as Record<string, unknown>;
    fields['code'] = 'EQ-PRESS-002';

    const outcome = expectFailure(await handler(CTX, conflicting));
    expect(outcome.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(repository.listDrafts(TENANT_ID)).toHaveLength(1);
  });

  it('payload.target 存在时 changeKind 为 amend', async () => {
    const { handler } = harness();

    const request = baseRequest();
    request['idempotencyKey'] = 'eq-draft-amend-1';
    const payload = request['payload'] as Record<string, unknown>;
    payload['target'] = { id: uuid(9), expectedVersion: 3 };

    const response = expectSuccess(await handler(CTX, request));
    expect(response.result.changeKind).toBe('amend');
    expect(response.result.draftVersion).toBe(1);
  });

  it('调用上下文非法时返回 INVALID_CONTEXT 且不落库', async () => {
    const { repository, handler } = harness();

    const blankTenant = expectFailure(
      await handler({ tenantId: '   ', actorId: ACTOR_ID }, baseRequest()),
    );
    expect(blankTenant.code).toBe('INVALID_CONTEXT');

    const blankActor = expectFailure(await handler({ tenantId: TENANT_ID, actorId: '' }, baseRequest()));
    expect(blankActor.code).toBe('INVALID_CONTEXT');

    expect(repository.listDrafts(TENANT_ID)).toHaveLength(0);
  });
});
