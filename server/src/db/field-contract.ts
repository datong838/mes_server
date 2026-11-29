/**
 * field-contract.ts —— 写入前字段契约校验（评审 A-1b 的运行时一半）。
 *
 * 表在 `field-contract.generated.ts`（从 entity-kinds.json + handler 记录接口生成），
 * 本文件只做「查表 + 判定」，不含任何手工字段清单——手工清单必然漂移。
 *
 * 语义（不猜，显性失败）：
 *   · kind 不在表里             → FIELD_CONTRACT_UNKNOWN_KIND（新 kind 必须先进表）
 *   · doc 不是普通对象          → FIELD_CONTRACT_INVALID_DOC
 *   · 缺必填字段 / 值为 null    → FIELD_CONTRACT_VIOLATION（details.missing 列出全部缺口）
 *   · 表的 required 为空        → 放行（表示「载荷类型没推到」，覆盖情况见 SUMMARY，不是「无要求」）
 *
 * 为什么缺字段算错误而不是补默认值：补默认值会把「handler 少写了一个字段」变成
 * 「数据里有一个看起来正常的空值」，读出来才发现语义已经坏了——这正是 M2 假成功的形状。
 */
import { PgRepoError } from './pg-repo.contract.js';
import {
  FIELD_CONTRACTS,
  FIELD_CONTRACT_SCALAR_WRITES,
  FIELD_CONTRACT_SUMMARY,
  FIELD_CONTRACT_UNRESOLVED,
  type FieldContractEntry,
} from './field-contract.generated.js';

export type { FieldContractEntry };
export { FIELD_CONTRACT_SCALAR_WRITES, FIELD_CONTRACT_SUMMARY, FIELD_CONTRACT_UNRESOLVED };

/** kind 的契约；未知 kind 返回 undefined（由调用方决定是拒绝还是放行）。 */
export function contractOf(kind: string): FieldContractEntry | undefined {
  return Object.prototype.hasOwnProperty.call(FIELD_CONTRACTS, kind) ? FIELD_CONTRACTS[kind] : undefined;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * 校验一条待写入的 doc。**写入前调用**，抛错即不写。
 * @throws PgRepoError code ∈ {FIELD_CONTRACT_UNKNOWN_KIND, FIELD_CONTRACT_INVALID_DOC, FIELD_CONTRACT_VIOLATION}
 */
export function validateRecord(kind: string, doc: unknown): void {
  const contract = contractOf(kind);
  if (contract === undefined) {
    throw new PgRepoError('FIELD_CONTRACT_UNKNOWN_KIND', `no field contract for kind "${kind}"`, { kind });
  }
  if (!isPlainObject(doc)) {
    throw new PgRepoError('FIELD_CONTRACT_INVALID_DOC', `doc for kind "${kind}" is not a plain object`, {
      kind,
      actual: Array.isArray(doc) ? 'array' : typeof doc,
    });
  }
  const missing = contract.required.filter((f) => {
    if (!Object.prototype.hasOwnProperty.call(doc, f)) return true;
    const v = doc[f];
    return v === undefined || v === null;
  });
  if (missing.length > 0) {
    throw new PgRepoError(
      'FIELD_CONTRACT_VIOLATION',
      `doc for kind "${kind}" missing required field(s): ${missing.join(', ')}`,
      { kind, missing, types: contract.types },
    );
  }
}

/** 只判不抛（给「先探测再决定」的调用方用）。 */
export function checkRecord(kind: string, doc: unknown): { ok: true } | { ok: false; code: string; missing: string[] } {
  try {
    validateRecord(kind, doc);
    return { ok: true };
  } catch (err) {
    if (err instanceof PgRepoError) {
      const missing = Array.isArray(err.details?.missing) ? (err.details?.missing as string[]) : [];
      return { ok: false, code: err.code, missing };
    }
    throw err;
  }
}

/** 覆盖率摘要（门禁与验收报告用）：74/75 kind 有必填字段、0 未推到、15 处标量写。 */
export function contractCoverage(): {
  kinds: number;
  kindsWithRequired: number;
  unresolved: number;
  scalarWrites: number;
} {
  const kinds = Object.keys(FIELD_CONTRACTS).length;
  const kindsWithRequired = Object.values(FIELD_CONTRACTS).filter((c) => c.required.length > 0).length;
  return {
    kinds,
    kindsWithRequired,
    unresolved: FIELD_CONTRACT_UNRESOLVED.length,
    scalarWrites: FIELD_CONTRACT_SCALAR_WRITES.length,
  };
}
