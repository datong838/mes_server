/**
 * json-repo.test.ts —— 通用 adapter 的门禁（a-01）。
 *
 * 这个文件存在的理由：adapter 的错**不会让接口报错**，只会让数据读不回来。
 * 所以七条断言全部围绕「写进去的，能不能按同一把钥匙读回来」：
 *   ① 三段分派键：同一 api 的 molds / receipts 两个同名 save 不得串库（mold.retire 实测如此）
 *   ② 写读同键：saveDraft(record) 与 findDraft(tenantId, draftId) 必须落到同一个 key
 *   ③ 双载荷：department.saveReceipt 要写两份（回执 + 草稿），丢一份接口也 2xx
 *   ④ CAS 返 boolean：版本号不符返回 false，且不得改动其它字段
 *   ⑤ insertIfAbsent：首次 inserted=true，重放 inserted=false 并带 existing
 *   ⑥ version 投影：getObjectVersion 从 doc.version 取数（不是行版本）
 *   ⑦ 规格外方法显性失败：不许"猜一个操作"糊过去
 */
import { describe, expect, it } from 'vitest';
import { createJsonRepo, routeOf, type JsonRepoDeps } from './json-repo.js';
import { PgRepoError } from './pg-repo.contract.js';
import type { JsonStore, StoredRecord } from './json-store.js';
import { contractOf } from './field-contract.js';

const TENANT = '11111111-1111-4111-8111-111111111111';

/** 内存版 JsonStore：行为对齐 PG 版（put 覆盖、insert 撞键抛、patch 按 doc.version CAS）。 */
function fakeStore(): JsonStore & { dump(): Map<string, StoredRecord<unknown>> } {
  const rows = new Map<string, StoredRecord<unknown>>();
  const id = (kind: string, key: string) => `${kind}\u0000${key}`;
  return {
    dump: () => rows,
    async get<T>(kind: string, key: string) {
      return rows.get(id(kind, key)) as StoredRecord<T> | undefined;
    },
    async put<T>(kind: string, key: string, doc: T) {
      const prev = rows.get(id(kind, key));
      const version = (prev?.version ?? 0) + 1;
      rows.set(id(kind, key), {
        key, doc, version,
        createdAt: prev?.createdAt ?? new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:01Z'),
      });
      return version;
    },
    async insert<T>(kind: string, key: string, doc: T) {
      if (rows.has(id(kind, key))) {
        throw new PgRepoError('RECORD_ALREADY_EXISTS', `${kind}/${key} already exists`, { kind, key });
      }
      rows.set(id(kind, key), {
        key, doc, version: 1,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:01Z'),
      });
      return 1;
    },
    async patch<T>(kind: string, key: string, expectedVersion: string, apply: (c: T) => T) {
      const rec = rows.get(id(kind, key));
      if (!rec) return undefined;
      const cur = (rec.doc as { version?: unknown }).version;
      if (String(cur) !== String(expectedVersion)) return undefined;
      const next = apply(rec.doc as T);
      rows.set(id(kind, key), { ...rec, doc: next, version: rec.version + 1, updatedAt: new Date() });
      return next;
    },
    async list<T>(kind: string) {
      return [...rows.entries()]
        .filter(([k]) => k.startsWith(`${kind}\u0000`))
        .map(([, v]) => v) as Array<StoredRecord<T>>;
    },
    async has(kind: string, key: string) {
      return rows.has(id(kind, key));
    },
    async count(kind: string) {
      return [...rows.keys()].filter((k) => k.startsWith(`${kind}\u0000`)).length;
    },
    async remove(kind: string, key: string) {
      return rows.delete(id(kind, key));
    },
  };
}

function repo(store: JsonStore, apiId: string, depsKey: string, extra: Partial<JsonRepoDeps> = {}) {
  // 默认关字段校验：本文件验的是"分派与键"，字段契约由 field-contract.test.ts 覆盖；
  // 需要验接线的地方显式传 validate: true。
  return createJsonRepo({ store, apiId, depsKey, tenantId: TENANT, validate: false, ...extra }) as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
}

describe('JsonRepo 三段分派键', () => {
  it('① 同一 api 的两个 save（molds / receipts）各落各的 kind，互不覆盖', async () => {
    const store = fakeStore();
    const molds = repo(store, 'mold.retire', 'molds');
    const receipts = repo(store, 'mold.retire', 'receipts');

    await molds.save({ id: 'M-1', status: 'retired', version: 2 });
    await receipts.save({ id: 'M-1', receiptId: 'R-1', status: 'ok' });

    const mold = (await molds.findById('M-1')) as Record<string, unknown> | undefined;
    // 回执仓储的读方法叫 findByIdempotencyKey（真实签名，不是 findById）
    const receipt = (await receipts.findByIdempotencyKey('M-1')) as Record<string, unknown> | undefined;
    expect(mold?.['status']).toBe('retired');
    expect(receipt?.['receiptId']).toBe('R-1');
    // 两个 kind 各一条，不是互相覆盖后只剩一条
    expect(store.dump().size).toBe(2);
  });

  it('② 写读同键：saveDraft(record) 之后 findDraft(tenantId, draftId) 能读回', async () => {
    const store = fakeStore();
    const equipment = repo(store, 'master.equipment.createDraft', 'repository');
    const draft = { draftId: 'D-9', tenantId: TENANT, code: 'EQ-1', draftVersion: 1 };
    await equipment.saveDraft(draft);

    // 读方法带租户参数：租户已经是行维度，必须被丢掉，否则键变成 "tenant\0D-9"
    const back = (await equipment.findDraft(TENANT, 'D-9')) as Record<string, unknown> | undefined;
    expect(back?.['code']).toBe('EQ-1');
  });

  it('②b 传别的租户 id 读不到（键里保留它，就不会撞到本租户的行）', async () => {
    const store = fakeStore();
    const equipment = repo(store, 'master.equipment.createDraft', 'repository');
    await equipment.saveDraft({ draftId: 'D-9', tenantId: TENANT, code: 'EQ-1' });

    // 语义：等于"本租户"的参数被丢掉（租户已是行维度）；
    // 不等于本租户的参数**保留在键里**，于是落到不同的 key、读不到。
    // 这是第二道闸：就算 store 层的租户隔离被绕过，也拿不到别人的行。
    const other = (await equipment.findDraft('99999999-9999-4999-8999-999999999999', 'D-9')) as
      | Record<string, unknown>
      | undefined;
    expect(other).toBeUndefined();
    // 本租户读得到（同上一条）
    expect((await equipment.findDraft(TENANT, 'D-9')) as Record<string, unknown>).toMatchObject({ code: 'EQ-1' });
  });
});

describe('JsonRepo 专用适配', () => {
  it('③ 双载荷：saveReceipt(key, receipt, draft) 两份都落盘，且 findReceipt 能读回回执', async () => {
    const store = fakeStore();
    const department = repo(store, 'master.department.createDraft', 'repo');
    const receipt = { draftId: 'D-1', idempotencyKey: 'IK-1', response: { ok: true } };
    const draft = { draftId: 'D-1', name: '研发部', code: 'RD' };

    await department.saveReceipt('IK-1', receipt, draft);

    expect(((await department.findReceipt('IK-1')) as Record<string, unknown>)['idempotencyKey']).toBe('IK-1');
    const draftRow = store.dump().get('departmentDraft:master.department.createDraft\u0000D-1');
    expect(draftRow?.doc).toMatchObject({ name: '研发部' });
  });

  it('④ CAS 返 boolean：版本不符返回 false，且不动其它字段', async () => {
    const store = fakeStore();
    const insp = repo(store, 'quality.openInspection', 'repo');
    await store.put('draftVersion:quality.openInspection', 'D-7', { version: 3, note: 'keep-me' });

    // kind 由 spec 决定，这里直接按 spec 的 kind 断言行为
    expect(await insp.updateDraftVersion('D-7', 3, 4)).toBe(true);
    const after = await store.get<Record<string, unknown>>('draftVersion:quality.openInspection', 'D-7');
    expect(after?.doc).toEqual({ version: 4, note: 'keep-me' });
    expect(await insp.updateDraftVersion('D-7', 3, 5)).toBe(false);
  });

  it('⑤ insertIfAbsent：首次 inserted=true，重放 inserted=false 且带 existing', async () => {
    const store = fakeStore();
    const sim = repo(store, 'simulation.profileRegistration.createDraft', 'repo');
    const record = { idempotencyKey: 'IK-2', code: 'P-1' };

    const first = (await sim.insertIfAbsent(record)) as { inserted: boolean };
    expect(first.inserted).toBe(true);
    const second = (await sim.insertIfAbsent(record)) as { inserted: boolean; existing?: unknown };
    expect(second.inserted).toBe(false);
    expect(second.existing).toMatchObject({ code: 'P-1' });
  });

  it('⑥ version 投影：getObjectVersion 取 doc.version（不是行版本）', async () => {
    const store = fakeStore();
    const agreement = repo(store, 'supplier.agreement.createDraft', 'repo');
    await store.put('objectVersion:supplier.agreement.createDraft', `quote\u0000Q-1`, { version: 7, x: 1 });
    // 行版本被 put 成 1，业务版本是 7；投影必须给 7
    expect(await agreement.getObjectVersion('quote', 'Q-1')).toBe(7);
    expect(await agreement.getObjectVersion('quote', 'Q-404')).toBeUndefined();
  });
});

describe('JsonRepo 显性失败', () => {
  it('⑦ 规格外的方法抛 REPO_ROUTE_UNKNOWN，不猜操作、不写任何东西', async () => {
    const store = fakeStore();
    const prod = repo(store, 'production.releaseOrder', 'store');
    let err: unknown;
    try {
      await prod.store('anything');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PgRepoError);
    expect((err as PgRepoError).code).toBe('REPO_ROUTE_UNKNOWN');
    expect(store.dump().size).toBe(0);
  });

  it('⑧ 反序列化/工具探测不会误触发分派（then/toJSON）', async () => {
    const store = fakeStore();
    const r = repo(store, 'mold.retire', 'molds');
    expect((r as unknown as { then?: unknown }).then).toBeUndefined();
    expect((r as unknown as { toJSON?: unknown }).toJSON).toBeUndefined();
  });

  it('⑨ 没建模的 kind 会通过回调暴露（不静默）', async () => {
    const store = fakeStore();
    const seen: string[] = [];
    const department = repo(store, 'master.department.createDraft', 'repo', {
      validate: true,
      onUnvalidatedKind: (k) => seen.push(k),
    });
    // 回执有契约（按契约的必填字段造 doc），草稿没有契约 → 应被回调暴露而不是静默通过
    const required = contractOf('receipt:master.department.createDraft')?.required ?? [];
    const receipt = Object.fromEntries(required.map((f) => [f, 'x']));
    receipt['idempotencyKey'] = 'IK-3';
    await department.saveReceipt('IK-3', receipt, { draftId: 'D-3' });
    expect(seen).toContain('departmentDraft:master.department.createDraft');
  });

  it('⑨b 接线：开着校验时缺必填字段 → FIELD_CONTRACT_VIOLATION（错误码带上 kind）', async () => {
    const store = fakeStore();
    const equipment = repo(store, 'master.equipment.createDraft', 'repository', { validate: true });
    let err: unknown;
    try {
      await equipment.saveDraft({ draftId: 'D-1' }); // 缺 approvalRef/businessDate/...
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PgRepoError);
    expect((err as PgRepoError).code).toBe('FIELD_CONTRACT_VIOLATION');
    expect((err as PgRepoError).details?.['kind']).toBe('equipmentDraft:master.equipment.createDraft');
    expect(store.dump().size).toBe(0); // 校验失败不许落盘
  });

  it('⑩ routeOf 三段键形状固定（供 registry 与验收脚本使用）', () => {
    expect(routeOf('mold.retire', 'molds', 'save')).toBe('mold.retire#molds#save');
  });
});
