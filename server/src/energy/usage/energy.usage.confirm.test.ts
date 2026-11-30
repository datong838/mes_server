import { describe, expect, it } from 'vitest';
import {
  createInMemoryRepo,
  handleEnergyUsageConfirm,
  validateConfirmRequest,
  type EnergyUsageConfirmDeps,
  type UsageRecord,
} from './energy.usage.confirm.handler.js';

function makeDeps(seed: UsageRecord[] = []): EnergyUsageConfirmDeps {
  let tick = 0;
  return {
    repo: createInMemoryRepo(seed),
    now: () => new Date(Date.UTC(2024, 0, 1, 0, 0, tick++)),
  };
}

const baseSeed: UsageRecord[] = [
  { usageId: 'u-1', status: 'staging', confirmedBy: null, confirmedAt: null },
  { usageId: 'u-2', status: 'rejected', confirmedBy: null, confirmedAt: null },
];

describe('energy.usage.confirm', () => {
  it('正常路径：确认 staging 用量记录', async () => {
    const deps = makeDeps(baseSeed);
    const res = await handleEnergyUsageConfirm(
      { usageId: 'u-1', confirmedBy: 'alice', idempotencyKey: 'k-1', remark: 'ok' },
      deps,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.usageId).toBe('u-1');
      expect(res.data.status).toBe('confirmed');
      expect(res.data.confirmedBy).toBe('alice');
      expect(res.data.idempotentReplay).toBe(false);
      expect(typeof res.data.confirmedAt).toBe('string');
    }
    const record = await deps.repo.findUsageRecord('u-1');
    expect(record?.status).toBe('confirmed');
  });

  it('参数非法：缺少 usageId / confirmedBy / idempotencyKey 返回 INVALID_ARGUMENT', async () => {
    const deps = makeDeps(baseSeed);
    const missingUsage = await handleEnergyUsageConfirm(
      { confirmedBy: 'alice', idempotencyKey: 'k-1' },
      deps,
    );
    expect(missingUsage.ok).toBe(false);
    if (!missingUsage.ok) {
      expect(missingUsage.error.code).toBe('INVALID_ARGUMENT');
    }

    const missingBy = await handleEnergyUsageConfirm(
      { usageId: 'u-1', idempotencyKey: 'k-1' },
      deps,
    );
    expect(missingBy.ok).toBe(false);
    if (!missingBy.ok) {
      expect(missingBy.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handleEnergyUsageConfirm('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const badRemark = validateConfirmRequest({
      usageId: 'u-1',
      confirmedBy: 'alice',
      idempotencyKey: 'k-1',
      remark: 42,
    });
    expect(badRemark.ok).toBe(false);
  });

  it('重复提交：同一幂等键返回既有结果且 idempotentReplay=true', async () => {
    const deps = makeDeps(baseSeed);
    const first = await handleEnergyUsageConfirm(
      { usageId: 'u-1', confirmedBy: 'alice', idempotencyKey: 'k-dup' },
      deps,
    );
    expect(first.ok).toBe(true);

    const second = await handleEnergyUsageConfirm(
      { usageId: 'u-1', confirmedBy: 'alice', idempotencyKey: 'k-dup' },
      deps,
    );
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.idempotentReplay).toBe(true);
      expect(second.data.confirmedAt).toBe(first.data.confirmedAt);
    }
  });

  it('业务冲突：记录不存在返回 NOT_FOUND，已拒绝返回 CONFLICT', async () => {
    const deps = makeDeps(baseSeed);
    const notFound = await handleEnergyUsageConfirm(
      { usageId: 'u-missing', confirmedBy: 'alice', idempotencyKey: 'k-x' },
      deps,
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    const rejected = await handleEnergyUsageConfirm(
      { usageId: 'u-2', confirmedBy: 'alice', idempotencyKey: 'k-y' },
      deps,
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe('CONFLICT');
    }
  });
});
