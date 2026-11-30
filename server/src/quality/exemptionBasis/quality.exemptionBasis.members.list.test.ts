import { describe, it, expect } from 'vitest';
import {
  createHandler,
  createInMemoryMembersRepo,
  validateRequest,
  idempotencyKeyOf,
  type ExemptionBasisMember,
  type MembersListResponse,
  type HandlerError,
} from './quality.exemptionBasis.members.list.handler.js';

function seed(): ExemptionBasisMember[] {
  const base = {
    tenantId: 't-1',
    basisId: 'b-1',
    bizDate: '2024-05-01',
    active: true,
    updatedAt: '2024-05-01T00:00:00.000Z',
  };
  return [
    { ...base, memberId: 'm-1', memberCode: 'C1', memberName: 'Alice', role: 'OWNER' },
    { ...base, memberId: 'm-2', memberCode: 'C2', memberName: 'Bob', role: 'APPROVER' },
    { ...base, memberId: 'm-3', memberCode: 'C3', memberName: 'Carol', role: 'VIEWER' },
    {
      ...base,
      memberId: 'm-9',
      memberCode: 'C9',
      memberName: 'Other',
      role: 'VIEWER',
      tenantId: 't-2',
    },
  ];
}

function isOk(v: MembersListResponse | HandlerError): v is MembersListResponse {
  return v.resultKind === 'OK';
}

describe('quality.exemptionBasis.members.list', () => {
  it('正常路径：按 tenant+basis+bizDate 锚点分页返回成员', async () => {
    const repo = createInMemoryMembersRepo(seed());
    const handler = createHandler({ repo });

    const resp = await handler({
      tenantId: 't-1',
      basisId: 'b-1',
      bizDate: '2024-05-01',
      pageSize: 2,
    });

    expect(isOk(resp)).toBe(true);
    if (!isOk(resp)) return;
    expect(resp.resultKind).toBe('OK');
    expect(resp.tenantId).toBe('t-1');
    expect(resp.basisId).toBe('b-1');
    expect(resp.bizDate).toBe('2024-05-01');
    expect(resp.total).toBe(3);
    expect(resp.items).toHaveLength(2);
    expect(resp.items.map((m) => m.memberId)).toEqual(['m-1', 'm-2']);
    expect(resp.nextCursor).not.toBeNull();

    const page2 = await handler({
      tenantId: 't-1',
      basisId: 'b-1',
      bizDate: '2024-05-01',
      pageSize: 2,
      cursor: resp.nextCursor,
    });
    expect(isOk(page2)).toBe(true);
    if (!isOk(page2)) return;
    expect(page2.items.map((m) => m.memberId)).toEqual(['m-3']);
    expect(page2.nextCursor).toBeNull();
  });

  it('参数非法：缺 tenantId / 非法 bizDate / pageSize 越界 均返回 INVALID_ARGUMENT', async () => {
    const repo = createInMemoryMembersRepo(seed());
    const handler = createHandler({ repo });

    const missingTenant = await handler({ basisId: 'b-1', bizDate: '2024-05-01' });
    expect(missingTenant.resultKind).toBe('ERROR');
    if (missingTenant.resultKind !== 'ERROR') return;
    expect(missingTenant.code).toBe('INVALID_ARGUMENT');

    const badDate = await handler({ tenantId: 't-1', basisId: 'b-1', bizDate: '2024-13-40' });
    expect(badDate.resultKind).toBe('ERROR');
    if (badDate.resultKind !== 'ERROR') return;
    expect(badDate.code).toBe('INVALID_ARGUMENT');

    const badPage = await handler({
      tenantId: 't-1',
      basisId: 'b-1',
      bizDate: '2024-05-01',
      pageSize: 500,
    });
    expect(badPage.resultKind).toBe('ERROR');
    if (badPage.resultKind !== 'ERROR') return;
    expect(badPage.code).toBe('INVALID_ARGUMENT');

    const notObject = validateRequest(null);
    expect('resultKind' in notObject && notObject.resultKind === 'ERROR').toBe(true);
  });

  it('重复提交（幂等）：相同请求得到相同 idempotencyKey 与一致结果', async () => {
    const repo = createInMemoryMembersRepo(seed());
    const handler = createHandler({ repo });

    const req = { tenantId: 't-1', basisId: 'b-1', bizDate: '2024-05-01', pageSize: 2 };
    const validated = validateRequest(req);
    // 显式收窄：`if (A && B) return` 之后 TS 只知道 !(A&&B)，
    // 推不出"validated 是请求体"；改成 `if (A) return` 才能在后面安全使用。
    expect('resultKind' in validated).toBe(false);
    if ('resultKind' in validated) return;

    const key1 = idempotencyKeyOf(validated);
    const key2 = idempotencyKeyOf(validated);
    expect(key1).toBe(key2);

    const first = await handler(req);
    const second = await handler(req);
    expect(isOk(first)).toBe(true);
    expect(isOk(second)).toBe(true);
    if (!isOk(first) || !isOk(second)) return;
    expect(second.items.map((m) => m.memberId)).toEqual(first.items.map((m) => m.memberId));
    expect(second.nextCursor).toBe(first.nextCursor);
    expect(second.total).toBe(first.total);
  });

  it('锚点不存在：返回 NOT_FOUND', async () => {
    const repo = createInMemoryMembersRepo(seed());
    const handler = createHandler({ repo });

    const resp = await handler({ tenantId: 't-1', basisId: 'b-1', bizDate: '2024-06-01' });
    expect(resp.resultKind).toBe('ERROR');
    if (resp.resultKind !== 'ERROR') return;
    expect(resp.code).toBe('NOT_FOUND');
  });
});
