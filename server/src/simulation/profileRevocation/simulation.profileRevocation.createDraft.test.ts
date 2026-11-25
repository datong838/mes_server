import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryProfileRevocationDraftRepo,
  SCHEMA_VERSION,
  SimulationProfileRevocationError,
  createDraftHandler,
  handleCreateDraftRequest,
  validateCreateDraftRequest,
  type CreateDraftRequest,
} from './simulation.profileRevocation.createDraft.handler.js';

const FIXED_NOW = (): Date => new Date('2025-03-04T10:00:00.000Z');

function makeRequest(idempotencyKey: string = randomUUID()): CreateDraftRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate: '2025-03-04',
    reason: 'profile revision superseded by governance policy revision',
    payload: {
      profileRevisionId: randomUUID(),
      profileControl: { id: randomUUID(), expectedVersion: '7' },
      impactSnapshot: { id: randomUUID(), expectedVersion: '12' },
      governancePolicyRevisionId: randomUUID(),
      scope: {
        legalEntityIds: [randomUUID()],
        siteIds: [randomUUID()],
        purposeCode: 'simulation_governance',
      },
      sourceEvidenceRevisionIds: [randomUUID()],
    },
  };
}

async function captureError(fn: () => Promise<unknown>): Promise<SimulationProfileRevocationError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof SimulationProfileRevocationError) return error;
    throw error;
  }
  throw new Error('expected the handler to reject, but it resolved');
}

describe('simulation.profileRevocation.createDraft', () => {
  it('normal: 生成 completed 回执并推进 CAS 版本', async () => {
    const repo = new InMemoryProfileRevocationDraftRepo();
    const request = makeRequest('idem-normal-1');

    const response = await createDraftHandler(request, { repo, now: FIXED_NOW });

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-normal-1');
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2025-03-04T10:00:00.000Z');
    expect(response.receipt.affectedObjects).toHaveLength(1);

    const affected = response.receipt.affectedObjects[0];
    expect(affected?.objectType).toBe('domain_draft');
    expect(affected?.revisionRef.kind).toBe('cas');
    expect(affected?.revisionRef.committedVersion).toBe('8');
    expect(affected?.objectId).toMatch(/^[0-9a-fA-F-]{36}$/);
    expect(repo.size).toBe(1);
  });

  it('invalid: 缺字段 / 非法日期 / 非法 BIGINT / 未知字段 均返回 INVALID_ARGUMENT', async () => {
    const repo = new InMemoryProfileRevocationDraftRepo();
    const base = makeRequest('idem-invalid-1');

    const missingReason: Record<string, unknown> = { ...base };
    delete missingReason.reason;
    const missingReasonError = await captureError(() => createDraftHandler(missingReason, { repo }));
    expect(missingReasonError.code).toBe('INVALID_ARGUMENT');
    expect(missingReasonError.path).toBe('reason');

    const badDate = { ...base, businessDate: '2025-02-30' };
    const badDateError = await captureError(() => createDraftHandler(badDate, { repo }));
    expect(badDateError.code).toBe('INVALID_ARGUMENT');
    expect(badDateError.path).toBe('businessDate');

    const badVersion = {
      ...base,
      payload: {
        ...base.payload,
        profileControl: { id: base.payload.profileControl.id, expectedVersion: '0123' },
      },
    };
    const badVersionError = await captureError(() => createDraftHandler(badVersion, { repo }));
    expect(badVersionError.code).toBe('INVALID_ARGUMENT');
    expect(badVersionError.path).toBe('payload.profileControl.expectedVersion');

    expect(() => validateCreateDraftRequest({ ...base, unexpectedField: true })).toThrow(
      SimulationProfileRevocationError,
    );

    // 校验失败不得落库
    expect(repo.size).toBe(0);
  });

  it('idempotent: 相同 idempotencyKey + 相同报文重放同一张草稿', async () => {
    const repo = new InMemoryProfileRevocationDraftRepo();
    const request = makeRequest('idem-replay-1');

    const first = await createDraftHandler(request, { repo, now: FIXED_NOW });
    const second = await createDraftHandler(request, { repo, now: FIXED_NOW });

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.affectedObjects[0]?.objectId).toBe(
      first.receipt.affectedObjects[0]?.objectId,
    );
    expect(second.receipt.affectedObjects[0]?.revisionRef.committedVersion).toBe('8');
    expect(repo.size).toBe(1);
  });

  it('conflict: 相同 idempotencyKey + 不同报文返回 IDEMPOTENCY_CONFLICT', async () => {
    const repo = new InMemoryProfileRevocationDraftRepo();
    const request = makeRequest('idem-conflict-1');
    await createDraftHandler(request, { repo, now: FIXED_NOW });

    const mutated = { ...request, reason: 'a totally different reason' };
    const error = await captureError(() => createDraftHandler(mutated, { repo }));

    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.path).toBe('idempotencyKey');
    expect(repo.size).toBe(1);
  });

  it('exhausted: expectedVersion 已达 BIGINT max 时返回 VERSION_EXHAUSTED', async () => {
    const repo = new InMemoryProfileRevocationDraftRepo();
    const base = makeRequest('idem-exhausted-1');
    const request = {
      ...base,
      payload: {
        ...base.payload,
        profileControl: { id: base.payload.profileControl.id, expectedVersion: '9223372036854775807' },
      },
    };

    const error = await captureError(() => createDraftHandler(request, { repo }));

    expect(error.code).toBe('VERSION_EXHAUSTED');
    expect(error.path).toBe('payload.profileControl.expectedVersion');
    expect(repo.size).toBe(0);
  });

  it('safe wrapper: 非抛出式入口把校验失败映射为 ok=false + 错误码', async () => {
    const repo = new InMemoryProfileRevocationDraftRepo();
    const base = makeRequest('idem-wrapper-1');

    const failure = await handleCreateDraftRequest({ ...base, reason: '' }, { repo });
    expect(failure.ok).toBe(false);
    if (!failure.ok) {
      expect(failure.code).toBe('INVALID_ARGUMENT');
      expect(failure.path).toBe('reason');
    }

    const success = await handleCreateDraftRequest(base, { repo, now: FIXED_NOW });
    expect(success.ok).toBe(true);
    if (success.ok) {
      expect(success.response.status).toBe('completed');
      expect(success.response.receipt.replayed).toBe(false);
    }

    expect(repo.size).toBe(1);
  });
});
