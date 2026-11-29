/**
 * field-contract.test.ts —— 步 9 项②的门禁（评审 A-1b）。
 *
 * 五件事必须成立：
 *   ① 表是从代码生成的，覆盖率可查（kind 数、有必填字段的 kind 数、未推到 0）
 *   ② 缺必填字段 → 抛 FIELD_CONTRACT_VIOLATION，且 details.missing 列出**全部**缺口
 *   ③ 值为 null / undefined 也算缺（不能拿空值糊过去）
 *   ④ 未知 kind → FIELD_CONTRACT_UNKNOWN_KIND（不猜、不静默放行）
 *   ⑤ 非对象 doc → FIELD_CONTRACT_INVALID_DOC
 *
 * 纯函数，不连库：这条门禁要能在任何机器上毫秒级跑完（卡级 verify 会反复用）。
 */
import { describe, expect, it } from 'vitest';
import {
  checkRecord,
  contractCoverage,
  contractOf,
  FIELD_CONTRACT_SCALAR_WRITES,
  FIELD_CONTRACT_UNRESOLVED,
  validateRecord,
} from './field-contract.js';
import { PgRepoError } from './pg-repo.contract.js';

/** 取一个真的有必填字段的 kind 做样本（表是生成的，不写死名字以防重生成后失效）。 */
function firstKindWithRequired(): string {
  // 逐个探测：表里 required 非空的第一个
  const probe = ['equipmentDraft:master.equipment.createDraft', 'inspection:quality.openInspection', 'mold'];
  for (const k of probe) {
    const c = contractOf(k);
    if (c && c.required.length > 0) return k;
  }
  throw new Error('field-contract 表里找不到有必填字段的 kind——生成器或表被改坏了');
}

describe('字段契约表（生成物）', () => {
  it('① 覆盖率可查，且没有「推到类型却查不到声明」的悬空', () => {
    const cov = contractCoverage();
    expect(cov.kinds).toBeGreaterThan(50);
    expect(cov.kindsWithRequired).toBeGreaterThan(10);
    // unresolved 必须是 0：非 0 表示载荷类型名解析失败，表就有洞
    expect(FIELD_CONTRACT_UNRESOLVED).toEqual([]);
    // 标量写（CAS / 存在性探测）允许存在，但要显性计数，不能混进「已覆盖」
    expect(cov.scalarWrites).toBe(FIELD_CONTRACT_SCALAR_WRITES.length);
  });

  it('② 缺必填字段 → FIELD_CONTRACT_VIOLATION，missing 列全部缺口', () => {
    const kind = firstKindWithRequired();
    const required = contractOf(kind)!.required;
    const doc: Record<string, unknown> = {};
    for (const f of required) doc[f] = 'x';
    // 先证完整 doc 能过（否则下面「缺了才报」没有意义）
    expect(() => validateRecord(kind, doc)).not.toThrow();

    const broken = { ...doc };
    const dropped = required.slice(0, 2);
    for (const f of dropped) delete broken[f];

    let err: unknown;
    try {
      validateRecord(kind, broken);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PgRepoError);
    const e = err as PgRepoError;
    expect(e.code).toBe('FIELD_CONTRACT_VIOLATION');
    expect([...(e.details?.missing as string[])].sort()).toEqual([...dropped].sort());
  });

  it('③ null / undefined 也算缺（空值不算「有」）', () => {
    const kind = firstKindWithRequired();
    const required = contractOf(kind)!.required;
    const doc: Record<string, unknown> = {};
    for (const f of required) doc[f] = 'x';
    doc[required[0]] = null;
    const r = checkRecord(kind, doc);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('FIELD_CONTRACT_VIOLATION');
      expect(r.missing).toContain(required[0]);
    }
  });

  it('④ 未知 kind → FIELD_CONTRACT_UNKNOWN_KIND（不静默放行）', () => {
    expect(() => validateRecord('kind-that-does-not-exist', { a: 1 })).toThrowError(
      /no field contract for kind/,
    );
    try {
      validateRecord('kind-that-does-not-exist', { a: 1 });
    } catch (e) {
      expect((e as PgRepoError).code).toBe('FIELD_CONTRACT_UNKNOWN_KIND');
    }
  });

  it('⑤ 非普通对象 → FIELD_CONTRACT_INVALID_DOC', () => {
    const kind = firstKindWithRequired();
    for (const bad of [null, [], 'x', 42]) {
      try {
        validateRecord(kind, bad);
        throw new Error('should have thrown');
      } catch (e) {
        expect((e as PgRepoError).code).toBe('FIELD_CONTRACT_INVALID_DOC');
      }
    }
  });

  it('⑥ 只判不抛的入口与抛错入口结论一致', () => {
    const kind = firstKindWithRequired();
    const required = contractOf(kind)!.required;
    const good: Record<string, unknown> = {};
    for (const f of required) good[f] = 1;
    expect(checkRecord(kind, good)).toEqual({ ok: true });
    expect(checkRecord(kind, {}).ok).toBe(false);
  });
});
