import { describe, expect, it } from 'vitest';
import {
  LinkDomainResultHandler,
  LinkDomainResultService,
  type LinkDomainResultRepo,
  type LinkRecord,
} from './improvement.linkDomainResult.handler.js';

class InMemoryRepo implements LinkDomainResultRepo {
  improvements = new Set<string>(['imp-1', 'imp-2']);
  domainResults = new Set<string>(['dr-1', 'dr-2']);
  records: LinkRecord[] = [];
  insertCalls = 0;

  async improvementExists(id: string): Promise<boolean> {
    return this.improvements.has(id);
  }
  async domainResultExists(id: string): Promise<boolean> {
    return this.domainResults.has(id);
  }
  async findByIdempotencyKey(key: string): Promise<LinkRecord | null> {
    return this.records.find((r) => r.idempotencyKey === key) ?? null;
  }
  async findByPair(improvementId: string, domainResultId: string): Promise<LinkRecord | null> {
    return (
      this.records.find(
        (r) => r.improvementId === improvementId && r.domainResultId === domainResultId,
      ) ?? null
    );
  }
  async insert(record: LinkRecord): Promise<LinkRecord> {
    this.insertCalls += 1;
    this.records.push(record);
    return record;
  }
}

function makeHandler(repo: InMemoryRepo): LinkDomainResultHandler {
  const service = new LinkDomainResultService(repo, () => new Date('2024-01-01T00:00:00.000Z'));
  return new LinkDomainResultHandler(service);
}

describe('improvement.linkDomainResult', () => {
  it('正常路径：成功关联并返回 linkId', async () => {
    const repo = new InMemoryRepo();
    const handler = makeHandler(repo);

    const res = await handler.handle({
      improvementId: 'imp-1',
      domainResultId: 'dr-1',
      linkedBy: 'user-1',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.improvementId).toBe('imp-1');
    expect(res.value.domainResultId).toBe('dr-1');
    expect(res.value.linkedBy).toBe('user-1');
    expect(res.value.linkedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.value.idempotent).toBe(false);
    expect(res.value.linkId).toMatch(/^lnk_[0-9a-f]{32}$/);
    expect(repo.records).toHaveLength(1);
  });

  it('参数非法：缺少 domainResultId 返回 INVALID_ARGUMENT', async () => {
    const repo = new InMemoryRepo();
    const handler = makeHandler(repo);

    const res = await handler.handle({ improvementId: 'imp-1', linkedBy: 'user-1' });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
    expect(res.error.details).toEqual({ field: 'domainResultId' });
    expect(repo.insertCalls).toBe(0);
  });

  it('参数非法：improvementId 含非法字符', async () => {
    const repo = new InMemoryRepo();
    const handler = makeHandler(repo);

    const res = await handler.handle({
      improvementId: 'bad id!',
      domainResultId: 'dr-1',
      linkedBy: 'user-1',
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
    expect(res.error.details).toEqual({ field: 'improvementId' });
  });

  it('重复提交：相同 idempotencyKey 只插入一次并标记 idempotent', async () => {
    const repo = new InMemoryRepo();
    const handler = makeHandler(repo);

    const payload = {
      improvementId: 'imp-1',
      domainResultId: 'dr-1',
      linkedBy: 'user-1',
      idempotencyKey: 'idem-abc',
    };

    const first = await handler.handle(payload);
    const second = await handler.handle(payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.idempotent).toBe(false);
    expect(second.value.idempotent).toBe(true);
    expect(second.value.linkId).toBe(first.value.linkId);
    expect(repo.insertCalls).toBe(1);
  });

  it('重复提交：相同 pair 无幂等键时返回既有记录', async () => {
    const repo = new InMemoryRepo();
    const handler = makeHandler(repo);

    const payload = { improvementId: 'imp-1', domainResultId: 'dr-1', linkedBy: 'user-1' };
    const first = await handler.handle(payload);
    const second = await handler.handle(payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.idempotent).toBe(true);
    expect(second.value.linkId).toBe(first.value.linkId);
    expect(repo.insertCalls).toBe(1);
  });

  it('业务错误：improvement 不存在返回 IMPROVEMENT_NOT_FOUND', async () => {
    const repo = new InMemoryRepo();
    const handler = makeHandler(repo);

    const res = await handler.handle({
      improvementId: 'imp-missing',
      domainResultId: 'dr-1',
      linkedBy: 'user-1',
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('IMPROVEMENT_NOT_FOUND');
  });
});
