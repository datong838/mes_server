/**
 * pg-repo.contract.test.ts —— 装配协议的门禁（步 6）。
 *
 * 这些断言保护的是「21 个并行 worker 能否产出可互相装配的代码」：
 *   · deps 键的归属判定（谁提供、有没有白名单外的自创键）
 *   · 事务边界（成功提交 / 抛错回滚 / 回滚自身失败不能吞掉原始错误）
 *   · 工厂包装器不改变引用（definePgRepo 只做类型约束，零运行时开销）
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import {
  assertDepsWhitelist,
  checkDepsCoverage,
  classifyDepsKey,
  definePgRepo,
  INJECTED_BY_REGISTRY,
  PgRepoError,
  repoErrors,
  STORAGE_KEYS,
  withTx,
} from './pg-repo.contract.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const NEEDS = join(HERE, '..', 'http', 'needs-repository.json');

/** 假连接池：记录 SQL 顺序，用于验证事务边界，不需要真库。 */
function fakePool(options: { failRollback?: boolean } = {}): { pool: Pool; calls: string[] } {
  const calls: string[] = [];
  const client = {
    query: async (sql: string) => {
      calls.push(sql);
      if (options.failRollback && /^rollback/i.test(sql)) throw new Error('rollback boom');
      return { rows: [] };
    },
    release: () => {
      calls.push('release');
    },
  };
  return { pool: { connect: async () => client } as unknown as Pool, calls };
}

describe('deps 白名单', () => {
  it('需接库清单的 requiredDeps 全部可分类（无白名单外的键）', () => {
    const needs = JSON.parse(readFileSync(NEEDS, 'utf8')) as {
      count?: number;
      by_deps: Array<{ apiId: string; requiredDeps: string[] }>;
    };
    // 数量与清单自带 count 自洽（2026-11-29：manifest 打分修正后 43→44，写死会烂）
    expect(needs.by_deps).toHaveLength(needs.count ?? needs.by_deps.length);
    expect(needs.by_deps.length).toBeGreaterThan(0);
    const unclassified = needs.by_deps.flatMap((d) =>
      checkDepsCoverage(d.requiredDeps).unclassified.map((k) => `${d.apiId}:${k}`),
    );
    expect(unclassified).toEqual([]);
  });

  it('注入类与存储类不重叠（重叠会让 registry 覆盖掉 repo 提供的实现）', () => {
    const both = [...INJECTED_BY_REGISTRY].filter((k) => STORAGE_KEYS.has(k));
    expect(both).toEqual([]);
  });

  it('classifyDepsKey 三态判定', () => {
    expect(classifyDepsKey('now')).toBe('injected');
    expect(classifyDepsKey('digest')).toBe('injected');
    expect(classifyDepsKey('repo')).toBe('storage');
    expect(classifyDepsKey('idempotencyStore')).toBe('storage');
    expect(classifyDepsKey('mySweetCustomRepo')).toBe('unknown');
  });

  it('assertDepsWhitelist 放行白名单键、拒绝自创键', () => {
    expect(() => assertDepsWhitelist({ repo: {}, receipts: {} }, 'demo')).not.toThrow();
    expect(() => assertDepsWhitelist({ repo: {}, foo: {} }, 'demo')).toThrow(/白名单外的键 \[foo\]/);
  });
});

describe('withTx 事务边界', () => {
  it('成功：begin → 业务语句 → commit → release', async () => {
    const { pool, calls } = fakePool();
    const result = await withTx(pool, async (client) => {
      await client.query('insert into records_data values (1)');
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(calls).toEqual(['begin', 'insert into records_data values (1)', 'commit', 'release']);
  });

  it('抛错：rollback 后原样抛出，连接仍释放', async () => {
    const { pool, calls } = fakePool();
    const boom = new Error('boom');
    await expect(
      withTx(pool, async (client) => {
        await client.query('insert into records_data values (1)');
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(calls).toEqual(['begin', 'insert into records_data values (1)', 'rollback', 'release']);
  });

  it('rollback 自身失败时，不吞掉原始错误', async () => {
    const { pool, calls } = fakePool({ failRollback: true });
    const boom = new Error('business failure');
    await expect(
      withTx(pool, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(calls).toEqual(['begin', 'rollback', 'release']);
  });

  it('支持指定隔离级别', async () => {
    const { pool, calls } = fakePool();
    await withTx(pool, async () => undefined, { isolation: 'serializable' });
    expect(calls[0]).toBe('begin isolation level serializable');
  });
});

describe('错误构造器', () => {
  it('不带业务码的字符串不会被当成错误码', () => {
    const err = repoErrors.notFound('mold', 'M-1');
    expect(err).toBeInstanceOf(PgRepoError);
    expect(err.code).toBe('MOLD_NOT_FOUND');
    expect(err.message).toContain('M-1');
  });

  it('版本冲突用 VERSION_CONFLICT（HTTP 层映射 409）', () => {
    const err = repoErrors.versionConflict('pieceControl', 'P-1', 3, 4);
    expect(err.code).toBe('VERSION_CONFLICT');
    expect(err.details).toMatchObject({ expected: 3, actual: 4 });
  });

  it('key 解析不出来时显性失败，不猜', () => {
    expect(repoErrors.keyUnresolved('saveDraft', 'no id field').code).toBe('REPO_KEY_UNRESOLVED');
  });
});

describe('definePgRepo', () => {
  it('只做类型约束，运行时返回同一个工厂引用', () => {
    const factory = () => ({ repo: {} });
    expect(definePgRepo(factory)).toBe(factory);
  });
});
