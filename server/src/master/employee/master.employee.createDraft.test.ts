import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  EmployeeDraftRepo,
  PROFILE_CODE,
  SCHEMA_VERSION,
  createCreateDraftHandler,
  type CreateDraftOutcome,
  type CreateDraftResponse,
} from './master.employee.createDraft.handler.js';

const TARGET_ID = '11111111-1111-4111-8111-111111111111';
const DEPARTMENT_ID = '22222222-2222-4222-8222-222222222222';
const EVIDENCE_REVISION_ID = '33333333-3333-4333-8333-333333333333';

const fixedNow = (): Date => new Date('2024-05-01T10:00:00.000Z');

function sequenceIds(): () => string {
  let counter = 0;
  return (): string => {
    counter += 1;
    return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
  };
}

interface RequestOverrides {
  readonly idempotencyKey?: string;
  readonly targetId?: string;
  readonly expectedVersion?: string;
  readonly code?: string;
  readonly name?: string;
  readonly businessDate?: string;
  readonly reason?: string;
  readonly hiredOn?: string | null;
}

function buildRequest(overrides: RequestOverrides = {}): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    code: overrides.code ?? 'EMP-0001',
    name: overrides.name ?? '张三',
    departmentId: { id: DEPARTMENT_ID, expectedVersion: '1' },
  };
  if (overrides.hiredOn !== null) {
    fields.hiredOn = overrides.hiredOn ?? '2024-04-01';
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    commandCode: COMMAND_CODE,
    profileCode: PROFILE_CODE,
    idempotencyKey: overrides.idempotencyKey ?? 'idem-key-0001',
    business: {
      businessDate: overrides.businessDate ?? '2024-05-01',
      reason: overrides.reason ?? '创建员工档案草稿',
      payload: {
        target: {
          id: overrides.targetId ?? TARGET_ID,
          expectedVersion: overrides.expectedVersion ?? '1',
        },
        fields,
        sourceEvidenceRevisionIds: [EVIDENCE_REVISION_ID],
      },
    },
  };
}

function expectOk(outcome: CreateDraftOutcome): CreateDraftResponse {
  if (!outcome.ok) {
    throw new Error(
      `expected success but got ${outcome.httpStatus}/${outcome.error.errorCode}: ${outcome.error.issues.join('; ')}`,
    );
  }
  expect(outcome.httpStatus).toBe(200);
  return outcome.body;
}

type FailureOutcome = Extract<CreateDraftOutcome, { ok: false }>;

function expectFailure(outcome: CreateDraftOutcome): FailureOutcome {
  if (outcome.ok) {
    throw new Error('expected failure but handler returned success');
  }
  return outcome;
}

describe('master.employee.createDraft', () => {
  it('正常路径：首次提交创建 employee_archive_draft 并返回 completed 回执', () => {
    const repo = new EmployeeDraftRepo();
    const handler = createCreateDraftHandler({ repo, now: fixedNow, newId: sequenceIds() });

    const body = expectOk(handler(buildRequest()));

    expect(body.schemaVersion).toBe(SCHEMA_VERSION);
    expect(body.commandCode).toBe(COMMAND_CODE);
    expect(body.profileCode).toBe(PROFILE_CODE);
    expect(body.status).toBe('completed');
    expect(body.idempotencyKey).toBe('idem-key-0001');
    expect(body.requestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(body.completedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(body.actualReceiptId).toMatch(/^[0-9a-f-]{36}$/);

    expect(body.result.kind).toBe('employee_archive_draft');
    expect(body.result.changeKind).toBe('create');
    expect(body.result.draftVersion).toBe('1');
    expect(body.result.employeeId).toBeNull();
    expect(body.result.employeeVersion).toBeNull();
    expect(body.result.assignmentControlCreated).toBe(false);
    expect(body.result.employmentAssignmentsChanged).toBe(false);
    expect(body.result.historicalLaborOrPayrollRewritten).toBe(false);
    expect(body.result.accountOrQualificationGranted).toBe(false);

    const drafts = repo.listDrafts();
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.code).toBe('EMP-0001');
    expect(drafts[0]?.departmentId).toBe(DEPARTMENT_ID);
  });

  it('重复提交（幂等）：相同幂等键 + 相同内容返回同一条回执且不重复建草稿', () => {
    const repo = new EmployeeDraftRepo();
    const handler = createCreateDraftHandler({ repo, now: fixedNow, newId: sequenceIds() });
    const request = buildRequest({ idempotencyKey: 'idem-repeat' });

    const first = expectOk(handler(request));
    const second = expectOk(handler(request));

    expect(second).toEqual(first);
    expect(second.actualReceiptId).toBe(first.actualReceiptId);
    expect(second.requestDigest).toBe(first.requestDigest);
    expect(repo.listDrafts()).toHaveLength(1);
  });

  it('重复提交（幂等键复用但内容不同）：409 IDEMPOTENCY_KEY_REUSED', () => {
    const repo = new EmployeeDraftRepo();
    const handler = createCreateDraftHandler({ repo, now: fixedNow, newId: sequenceIds() });

    expectOk(handler(buildRequest({ idempotencyKey: 'idem-shared', name: '张三' })));
    const failure = expectFailure(handler(buildRequest({ idempotencyKey: 'idem-shared', name: '李四' })));

    expect(failure.httpStatus).toBe(409);
    expect(failure.error.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(failure.error.idempotencyKey).toBe('idem-shared');
    expect(repo.listDrafts()).toHaveLength(1);
  });

  it('参数非法：空 name / 非法 uuid / 未知字段 / 非对象请求均被拒绝且不落库', () => {
    const repo = new EmployeeDraftRepo();
    const handler = createCreateDraftHandler({ repo, now: fixedNow, newId: sequenceIds() });

    const emptyName = expectFailure(handler(buildRequest({ name: '' })));
    expect(emptyName.httpStatus).toBe(400);
    expect(emptyName.error.errorCode).toBe('VALIDATION_FAILED');
    expect(emptyName.error.issues.some((issue) => issue.includes('fields.name'))).toBe(true);

    const badUuid = expectFailure(handler(buildRequest({ targetId: 'not-a-uuid' })));
    expect(badUuid.error.errorCode).toBe('VALIDATION_FAILED');
    expect(badUuid.error.issues.some((issue) => issue.includes('target.id'))).toBe(true);

    const unknownKey = expectFailure(handler({ ...buildRequest(), unexpectedKey: true }));
    expect(unknownKey.error.errorCode).toBe('VALIDATION_FAILED');
    expect(unknownKey.error.issues.some((issue) => issue.includes('unexpectedKey'))).toBe(true);

    const notObject = expectFailure(handler('boom'));
    expect(notObject.httpStatus).toBe(400);
    expect(notObject.error.errorCode).toBe('VALIDATION_FAILED');

    expect(repo.listDrafts()).toHaveLength(0);
  });

  it('正常路径：同一档案再次提交按 amend 返回递增版本与同一 draftId', () => {
    const repo = new EmployeeDraftRepo();
    const handler = createCreateDraftHandler({ repo, now: fixedNow, newId: sequenceIds() });

    const created = expectOk(handler(buildRequest({ idempotencyKey: 'idem-create' })));
    const amended = expectOk(
      handler(buildRequest({ idempotencyKey: 'idem-amend', expectedVersion: '1', name: '李四' })),
    );

    expect(amended.result.changeKind).toBe('amend');
    expect(amended.result.employeeId).toBe(TARGET_ID);
    expect(amended.result.employeeVersion).toBe('2');
    expect(amended.result.draftVersion).toBe('2');
    expect(amended.result.draftId).toBe(created.result.draftId);
    expect(amended.result.draftRevisionId).not.toBe(created.result.draftRevisionId);
    expect(repo.listDrafts()[0]?.name).toBe('李四');
  });

  it('参数非法（乐观锁）：expectedVersion 过期返回 409 VERSION_CONFLICT', () => {
    const repo = new EmployeeDraftRepo();
    const handler = createCreateDraftHandler({ repo, now: fixedNow, newId: sequenceIds() });

    expectOk(handler(buildRequest({ idempotencyKey: 'idem-first' })));
    const conflict = expectFailure(
      handler(buildRequest({ idempotencyKey: 'idem-stale', expectedVersion: '9' })),
    );

    expect(conflict.httpStatus).toBe(409);
    expect(conflict.error.errorCode).toBe('VERSION_CONFLICT');
    expect(conflict.error.issues.some((issue) => issue.includes('expectedVersion=9'))).toBe(true);
    expect(repo.listDrafts()[0]?.version).toBe('1');
  });
});
