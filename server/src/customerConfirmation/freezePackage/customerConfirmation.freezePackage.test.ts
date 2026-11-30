import { describe, it, expect, beforeEach } from 'vitest';
import {
  createFreezePackageHandler,
  InMemoryPackageRepo,
  FreezePackageErrorCode,
  type FreezePackageHandler,
  type PackageRecord,
  type FreezePackageResponse,
} from './customerConfirmation.freezePackage.handler.js';

function makeRecord(overrides: Partial<PackageRecord> = {}): PackageRecord {
  return {
    packageId: 'pkg-001',
    customerId: 'cust-001',
    confirmationId: 'conf-001',
    status: 'DRAFT',
    version: 1,
    frozenAt: null,
    frozenBy: null,
    ...overrides,
  };
}

function makeRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    packageId: 'pkg-001',
    customerId: 'cust-001',
    confirmationId: 'conf-001',
    operatorId: 'op-001',
    idempotencyKey: 'idem-001',
    ...overrides,
  };
}

describe('customerConfirmation.freezePackage', () => {
  let repo: InMemoryPackageRepo;
  let handler: FreezePackageHandler;
  let clock: number;

  beforeEach(() => {
    repo = new InMemoryPackageRepo();
    repo.seed(makeRecord());
    clock = 0;
    handler = createFreezePackageHandler({
      repo,
      now: () => {
        clock += 1;
        return `2024-01-01T00:00:0${clock}.000Z`;
      },
      newId: () => 'generated-id',
    });
  });

  it('正常路径：冻结 DRAFT 包并返回 FROZEN', async () => {
    const res = await handler.handle(makeRequest());
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    const body = res.body as FreezePackageResponse;
    expect(body.packageId).toBe('pkg-001');
    expect(body.status).toBe('FROZEN');
    expect(body.version).toBe(2);
    expect(body.frozenBy).toBe('op-001');
    expect(body.idempotentReplay).toBe(false);
    expect(body.frozenAt).toMatch(/^2024-01-01T/);

    const stored = await repo.findById('pkg-001');
    expect(stored?.status).toBe('FROZEN');
    expect(stored?.version).toBe(2);
  });

  it('参数非法：缺少 packageId 返回 400 INVALID_ARGUMENT', async () => {
    const res = await handler.handle(makeRequest({ packageId: '' }));
    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
    const body = res.body as { code: string; message: string };
    expect(body.code).toBe(FreezePackageErrorCode.INVALID_ARGUMENT);
    expect(body.message).toContain('packageId');
  });

  it('参数非法：expectedVersion 非整数返回 400', async () => {
    const res = await handler.handle(makeRequest({ expectedVersion: 1.5 }));
    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
    const body = res.body as { code: string };
    expect(body.code).toBe(FreezePackageErrorCode.INVALID_ARGUMENT);
  });

  it('参数非法：非对象入参返回 400', async () => {
    const res = await handler.handle('not-an-object');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
    const body = res.body as { code: string };
    expect(body.code).toBe(FreezePackageErrorCode.INVALID_ARGUMENT);
  });

  it('重复提交（幂等）：同一 idempotencyKey 返回相同结果且不重复冻结', async () => {
    const first = await handler.handle(makeRequest());
    expect(first.ok).toBe(true);
    const firstBody = first.body as FreezePackageResponse;

    const second = await handler.handle(makeRequest());
    expect(second.ok).toBe(true);
    const secondBody = second.body as FreezePackageResponse;

    expect(secondBody.packageId).toBe(firstBody.packageId);
    expect(secondBody.version).toBe(firstBody.version);
    expect(secondBody.frozenAt).toBe(firstBody.frozenAt);
    expect(secondBody.idempotentReplay).toBe(true);

    const stored = await repo.findById('pkg-001');
    expect(stored?.version).toBe(2);
  });

  it('包不存在返回 404 NOT_FOUND', async () => {
    const res = await handler.handle(makeRequest({ packageId: 'pkg-missing' }));
    expect(res.ok).toBe(false);
    expect(res.status).toBe(404);
    const body = res.body as { code: string };
    expect(body.code).toBe(FreezePackageErrorCode.NOT_FOUND);
  });

  it('版本冲突返回 409 CONFLICT', async () => {
    const res = await handler.handle(makeRequest({ expectedVersion: 99 }));
    expect(res.ok).toBe(false);
    expect(res.status).toBe(409);
    const body = res.body as { code: string };
    expect(body.code).toBe(FreezePackageErrorCode.CONFLICT);
  });
});
