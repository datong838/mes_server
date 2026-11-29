import { describe, expect, it } from 'vitest';

import {
  InMemoryMoldRestoreQualifiedRepo,
  SCHEMA_VERSION,
  restoreQualified,
} from './mold.restoreQualified.handler.js';
import type {
  ErrorCode,
  HandlerResult,
  MoldRecord,
  RestoreQualifiedResponse,
} from './mold.restoreQualified.handler.js';

const FIXED_NOW = new Date('2024-05-01T08:00:00.000Z');
const now = (): Date => FIXED_NOW;

function seedRepo(): InMemoryMoldRestoreQualifiedRepo {
  const seed: MoldRecord[] = [
    { moldId: 'MOLD-001', status: 'UNQUALIFIED', version: 3, updatedAt: '2024-04-01T00:00:00.000Z' },
    { moldId: 'MOLD-ALREADY', status: 'QUALIFIED', version: 5, updatedAt: '2024-04-02T00:00:00.000Z' },
    { moldId: 'MOLD-SCRAPPED', status: 'SCRAPPED', version: 1, updatedAt: '2024-04-03T00:00:00.000Z' },
  ];
  return new InMemoryMoldRestoreQualifiedRepo(seed);
}

interface RequestOverrides {
  readonly moldId?: string;
  readonly idempotencyKey?: string;
  readonly admissionMoldId?: string;
  readonly passed?: boolean;
}

function makeRequest(overrides: RequestOverrides = {}): Record<string, unknown> {
  const moldId = overrides.moldId ?? 'MOLD-001';
  return {
    schemaVersion: SCHEMA_VERSION,
    baseRequest: {
      moldId,
      operatorId: 'OP-77',
      restoreReason: 'quality re-inspection passed',
      idempotencyKey: overrides.idempotencyKey ?? 'idem-0001',
      requestedAt: '2024-05-01T07:59:00.000Z',
    },
    normalQualityAdmission: {
      admissionId: 'ADM-9001',
      moldId: overrides.admissionMoldId ?? moldId,
      inspectorId: 'QC-12',
      qualityGate: 'QUALIFIED_PASS',
      passed: overrides.passed ?? true,
      admittedAt: '2024-05-01T07:58:00.000Z',
    },
  };
}

function expectOk(result: HandlerResult<RestoreQualifiedResponse>): RestoreQualifiedResponse {
  if (!result.ok) {
    throw new Error(`expected success but got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function expectErrorCode(
  result: HandlerResult<RestoreQualifiedResponse>,
  code: ErrorCode,
): void {
  expect(result.ok).toBe(false);
  if (result.ok) {
    return;
  }
  expect(result.error.code).toBe(code);
  expect(result.error.message.length).toBeGreaterThan(0);
}

describe('mold.restoreQualified', () => {
  it('正常路径：UNQUALIFIED 模具恢复为 QUALIFIED 并落库 + 写幂等记录', async () => {
    const repo = seedRepo();
    const value = expectOk(await restoreQualified(makeRequest(), { repo, now }));

    expect(value.schemaVersion).toBe(SCHEMA_VERSION);
    expect(value.baseResult).toEqual({
      moldId: 'MOLD-001',
      previousStatus: 'UNQUALIFIED',
      currentStatus: 'QUALIFIED',
      restored: true,
      appliedAt: FIXED_NOW.toISOString(),
    });
    expect(value.normalQualityResult).toEqual({
      admissionId: 'ADM-9001',
      admitted: true,
      decisionCode: 'RESTORED_QUALIFIED',
      decidedAt: FIXED_NOW.toISOString(),
    });

    const mold = await repo.findMold('MOLD-001');
    expect(mold?.status).toBe('QUALIFIED');
    expect(mold?.version).toBe(4);
    expect((await repo.findIdempotency('idem-0001'))?.fingerprint.length).toBe(64);
  });

  it('正常路径：已合格的模具不重复升版，decisionCode 为 ALREADY_QUALIFIED', async () => {
    const repo = seedRepo();
    const value = expectOk(
      await restoreQualified(makeRequest({ moldId: 'MOLD-ALREADY', idempotencyKey: 'idem-already' }), {
        repo,
        now,
      }),
    );

    expect(value.baseResult.restored).toBe(false);
    expect(value.baseResult.previousStatus).toBe('QUALIFIED');
    expect(value.normalQualityResult.decisionCode).toBe('ALREADY_QUALIFIED');
    expect((await repo.findMold('MOLD-ALREADY'))?.version).toBe(5);
  });

  const invalidCases: ReadonlyArray<{
    readonly name: string;
    readonly input: unknown;
    readonly code: ErrorCode;
  }> = [
    { name: '入参为 null', input: null, code: 'INVALID_ARGUMENT' },
    { name: '入参为数组', input: [makeRequest()], code: 'INVALID_ARGUMENT' },
    {
      name: 'schemaVersion 不匹配',
      input: { ...makeRequest(), schemaVersion: 'u21-normal-consumer.design.0' },
      code: 'UNSUPPORTED_SCHEMA_VERSION',
    },
    { name: 'moldId 为空白', input: makeRequest({ moldId: '   ' }), code: 'INVALID_ARGUMENT' },
    {
      name: '缺少 normalQualityAdmission',
      input: { schemaVersion: SCHEMA_VERSION, baseRequest: makeRequest()['baseRequest'] },
      code: 'INVALID_ARGUMENT',
    },
    {
      name: 'admission.moldId 与 baseRequest.moldId 不一致',
      input: makeRequest({ admissionMoldId: 'MOLD-OTHER' }),
      code: 'ADMISSION_MISMATCH',
    },
  ];

  for (const testCase of invalidCases) {
    it(`参数非法：${testCase.name} -> ${testCase.code}`, async () => {
      const repo = seedRepo();
      expectErrorCode(await restoreQualified(testCase.input, { repo, now }), testCase.code);
      expect((await repo.findMold('MOLD-001'))?.status).toBe('UNQUALIFIED');
    });
  }

  it('重复提交（幂等）：相同 idempotencyKey + 相同 payload 返回同一结果且不重复改库', async () => {
    const repo = seedRepo();
    const request = makeRequest({ idempotencyKey: 'idem-repeat' });

    const first = expectOk(await restoreQualified(request, { repo, now }));
    const second = expectOk(await restoreQualified(request, { repo, now }));

    expect(second).toEqual(first);
    expect((await repo.findMold('MOLD-001'))?.version).toBe(4);
  });

  it('重复提交（幂等冲突）：同一 idempotencyKey 携带不同 payload -> IDEMPOTENCY_CONFLICT', async () => {
    const repo = seedRepo();
    expectOk(await restoreQualified(makeRequest({ idempotencyKey: 'idem-conflict' }), { repo, now }));

    const conflicting = makeRequest({
      idempotencyKey: 'idem-conflict',
      moldId: 'MOLD-ALREADY',
      admissionMoldId: 'MOLD-ALREADY',
    });
    expectErrorCode(await restoreQualified(conflicting, { repo, now }), 'IDEMPOTENCY_CONFLICT');
  });

  it('业务异常：模具不存在 -> MOLD_NOT_FOUND', async () => {
    const repo = seedRepo();
    expectErrorCode(
      await restoreQualified(makeRequest({ moldId: 'MOLD-MISSING', idempotencyKey: 'idem-missing' }), {
        repo,
        now,
      }),
      'MOLD_NOT_FOUND',
    );
  });

  it('业务异常：模具已报废 -> MOLD_STATUS_CONFLICT', async () => {
    const repo = seedRepo();
    expectErrorCode(
      await restoreQualified(makeRequest({ moldId: 'MOLD-SCRAPPED', idempotencyKey: 'idem-scrap' }), {
        repo,
        now,
      }),
      'MOLD_STATUS_CONFLICT',
    );
    expect((await repo.findMold('MOLD-SCRAPPED'))?.status).toBe('SCRAPPED');
  });

  it('业务异常：合格准入未通过 -> ADMISSION_REJECTED', async () => {
    const repo = seedRepo();
    expectErrorCode(
      await restoreQualified(makeRequest({ passed: false, idempotencyKey: 'idem-rejected' }), {
        repo,
        now,
      }),
      'ADMISSION_REJECTED',
    );
    expect((await repo.findMold('MOLD-001'))?.status).toBe('UNQUALIFIED');
  });
});
