import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  publishRole,
  validatePublishRequest,
  type PublishDeps,
  type RoleRecord,
} from './access.role.publish.handler.js';

const FIXED_NOW = new Date('2024-05-06T07:08:09.123Z');
const ROLE_ID = 'role-1';

/**
 * 2026-11-30 重写：原测试 import 了不存在的 `handler`（实现里只有
 * publishRole / validatePublishRequest / createInMemoryDeps），并按
 * {ok,data} 取结果——类型 16 处报错。现按真实契约重写。
 */
function seedRole(overrides: Partial<RoleRecord> = {}): RoleRecord {
  return {
    roleId: ROLE_ID,
    name: '仓库管理员',
    status: 'draft',
    version: 1,
    createdAt: '2024-05-01T00:00:00.000Z',
    updatedAt: '2024-05-01T00:00:00.000Z',
    ...overrides,
  };
}

/** 用内存实现，但把时钟与 ID 固定住，断言才稳定 */
function makeDeps(seed: RoleRecord[] = [seedRole()]): PublishDeps {
  const deps = createInMemoryDeps(seed);
  deps.clock = { now: () => FIXED_NOW };
  let seq = 0;
  deps.idGenerator = { next: () => `rcpt_${(seq += 1)}` };
  return deps;
}

function req(overrides: Record<string, unknown> = {}) {
  return {
    roleId: ROLE_ID,
    idempotencyKey: 'idem-1',
    publishedBy: 'user-1',
    ...overrides,
  };
}

describe('access.role.publish', () => {
  it('发布成功：status=published、version +1、resultKind=published', async () => {
    const deps = makeDeps();
    const res = await publishRole(req(), deps);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.resultKind).toBe('published');
    expect(res.value.roleId).toBe(ROLE_ID);
    expect(res.value.publishedAt).toBe(FIXED_NOW.toISOString());

    const stored = await deps.roleRepo.findById(ROLE_ID);
    expect(stored?.status).toBe('published');
    expect(stored?.version).toBe(2);
    expect(stored?.publishedAt).toBe(FIXED_NOW.toISOString());
  });

  it('幂等重放：同 key 同 role → already_published，receipt 不变', async () => {
    const deps = makeDeps();

    const first = await publishRole(req(), deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await publishRole(req(), deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.resultKind).toBe('already_published');
    expect(second.value.receiptId).toBe(first.value.receiptId);
    // 版本没有被再 +1
    expect((await deps.roleRepo.findById(ROLE_ID))?.version).toBe(2);
  });

  it('幂等冲突：同 key 不同 role → IDEMPOTENCY_CONFLICT', async () => {
    const deps = makeDeps([seedRole(), seedRole({ roleId: 'role-2' })]);

    const first = await publishRole(req(), deps);
    expect(first.ok).toBe(true);

    const res = await publishRole(req({ roleId: 'role-2' }), deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('角色不存在 → ROLE_NOT_FOUND', async () => {
    const deps = makeDeps([]);
    const res = await publishRole(req(), deps);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('ROLE_NOT_FOUND');
  });

  it('角色已发布但没有 receipt → 补一张 receipt，resultKind=already_published', async () => {
    const deps = makeDeps([
      seedRole({ status: 'published', publishedAt: '2024-01-01T00:00:00.000Z' }),
    ]);
    const res = await publishRole(req(), deps);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.resultKind).toBe('already_published');
    expect(res.value.publishedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('角色已归档 → ROLE_NOT_PUBLISHABLE', async () => {
    const deps = makeDeps([seedRole({ status: 'archived' })]);
    const res = await publishRole(req(), deps);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('ROLE_NOT_PUBLISHABLE');
  });

  it('参数校验：缺 roleId → INVALID_REQUEST', () => {
    const res = validatePublishRequest({ idempotencyKey: 'idem-1', publishedBy: 'user-1' });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_REQUEST');
  });
});
