#!/usr/bin/env tsx
/**
 * gen-entity-kinds.ts —— 步 5 产出：`apiId × 方法 → kind` 的机器可查映射。
 *
 * 背景（评审 A-1，P0）：kind 若按 `${apiId}:${方法}` 派生，版本边界就切在 api 上；
 * 而同一业务实体被多个 api 读写时（实测 pieceControl / mold / approvalBinding /
 * ruleDefinition），同一实体落两行、version 各管各 → **跨 api 的 CAS 静默失效**。
 *
 * 实测证据（2026-11-29，见 scripts/out/entity-kind-map.json 与方案 §3.3.6）：
 *   同名类型跨 api 时结构常常不同，所以不能一律"同名同 kind"：
 *     · PieceControlRecord  dispose{version,disposedAt,disposalMode,…} vs
 *                            extendRetention{version,retentionUntil,updatedAt,…}  → 同实体两种投影
 *     · StoredReceipt       4 种形状（3~5 字段不等）                              → 各 api 自己的回执
 *     · rule.draft          interestCommission 的 StoredDraft 是**命令记录**，
 *                            scenarioSuite 的 DraftRecord 才是**业务草稿**        → 不同实体
 *
 * 因此分三类：
 *   K1 横切（receipt/idempotency）：**按 api 分 kind**，写用整条替换（replace）
 *      —— 只有写它的 api 会读它，形状各不相同，合并不但无益还会互相覆盖字段
 *   K2 业务实体（跨 api 共享）：**同 kind**，doc 是规范聚合，写必须
 *      **load → 打补丁 → 带 expectedVersion CAS 保存**（patch），不许整条覆盖
 *   K3 单 api 实体：按 api 分 kind，replace
 *
 * 产出 src/db/entity-kinds.json，b 卡与并发测试以它为准。
 * 用法：tsx scripts/gen-entity-kinds.ts [--check]
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..');
const ANALYSIS = join(SERVER, 'scripts', 'out', 'entity-kind-map.json');
const OUT = join(SERVER, 'src', 'db', 'entity-kinds.json');

type KindClass = 'K1-cross-cutting' | 'K2-shared-entity' | 'K2-aggregate-commit' | 'K3-single-api';
type Semantics = 'replace' | 'patch' | 'read' | 'probe';

interface Entry {
  apiId: string;
  iface: string;
  method: string;
  entity: string;
  kind: string;
  kindClass: KindClass;
  access: string;
  semantics: Semantics;
  /** 首个参数（类型决定了聚合提交要不要拆解）。 */
  keyParam?: string;
  /** 聚合提交：一个事务里写多个实体，必须拆解成底层 kind，不能自成 kind。 */
  needsDecomposition?: boolean;
  decomposeInto?: string[];
  note?: string;
}

interface Analysis {
  apis: Array<{
    apiId: string;
    domain: string;
    methods: Array<{ iface: string; method: string; access: string; entity: string; basis: string; keyParam: string; returns: string }>;
  }>;
  shared: Array<{ entity: string; apis: string[] }>;
}

/** K2：确认为「同一业务实体、跨 api 共享」的（域.实体）。 */
const SHARED_ENTITIES = new Set([
  'mold.mold',                       // mold.retire / restoreQualified / createMaintenanceRequest
  'quality.pieceControl',            // dispose / extendRetention（P0 现场）
  'quality.approvalBinding',         // extendRetention / reconcileUnknown
  'quality.dependencySnapshot',      // openInspection(probe) / extendRetention(read)
  'quality.validationReport',        // openInspection(probe) / publishDraftPlan(read)
  'rule.ruleDefinition',             // countVariance / partitionCapacity
]);

/** 同名但判定为**不同实体**的（域.实体）→ 强制按 api 分 kind。 */
const SPLIT_EVEN_IF_SHARED = new Set([
  'rule.draft',        // interestCommission 的 StoredDraft 是命令记录，不是业务草稿
  'master.draft',      // EquipmentDraftRecord(12 字段) ≠ legalEntity DraftRecord(9)
  'master.command',    // StoredCommand(5) ≠ StoredCommandRecord(2)
  'rule.control',      // RuleRevisionControlRecord ≠ 定义控制记录
  'rule.command',      // 各 api 自己的命令记录
]);

/** 分析阶段推断不出的 3 个，人工裁定（此处显式写死，不猜）。 */
const MANUAL: Record<string, { kind: string; kindClass: KindClass; semantics: Semantics; note: string }> = {
  'master.uom.createDraft::isAccessibleRevision': {
    kind: 'evidenceRevision:master.uom.createDraft',
    kindClass: 'K3-single-api',
    semantics: 'probe',
    note: '只判定证据修订可访问性；证据本身由外部系统维护，本地只读',
  },
  'rule.partitionCapacity.createDraft::compareAndSwapVersion': {
    kind: 'ruleDefinition',
    kindClass: 'K2-shared-entity',
    semantics: 'patch',
    note: 'CAS 推进规则定义版本 → 与 countVariance 同一实体',
  },
  'transport.route.createDraft::save': {
    kind: 'receipt:transport.route.createDraft',
    kindClass: 'K1-cross-cutting',
    semantics: 'replace',
    note: '按 idempotencyKey 存回执，只有本 api 读',
  },
};

const CROSS_CUTTING = /^(receipt|idempotency)$/;

function kindOf(domain: string, entity: string, apiId: string, method: string): { kind: string; kindClass: KindClass } {
  const key = `${domain}.${entity}`;
  if (CROSS_CUTTING.test(entity)) {
    return { kind: `${entity}:${apiId}`, kindClass: 'K1-cross-cutting' };
  }
  if (SHARED_ENTITIES.has(key) && !SPLIT_EVEN_IF_SHARED.has(key)) {
    return { kind: entity, kindClass: 'K2-shared-entity' };
  }
  return { kind: `${entity}:${apiId}`, kindClass: 'K3-single-api' };
}

function semanticsOf(access: string, kindClass: KindClass): Semantics {
  if (access === 'read') return 'read';
  if (access === 'probe') return 'probe';
  // 写：K2 必须打补丁（保存其它 api 写的字段），K1/K3 可整条替换
  return kindClass === 'K2-shared-entity' ? 'patch' : 'replace';
}

function main(): number {
  const checkOnly = process.argv.includes('--check');
  if (!existsSync(ANALYSIS)) {
    console.error(`缺少分析产物：${ANALYSIS}。先跑 tsx scripts/gen-entity-kind-map.ts`);
    return 2;
  }
  const a = JSON.parse(readFileSync(ANALYSIS, 'utf8')) as Analysis;

  const entries: Entry[] = [];
  for (const api of a.apis) {
    for (const m of api.methods) {
      const manual = MANUAL[`${api.apiId}::${m.method}`];
      if (m.entity === '?' && !manual) {
        console.error(`✗ ${api.apiId}::${m.method} 实体未推断且无人工裁定`);
        return 1;
      }
      const resolved = manual
        ? { kind: manual.kind, kindClass: manual.kindClass }
        : kindOf(api.domain, m.entity, api.apiId, m.method);
      // 聚合提交：commit/apply/commitXxx 且首参是 Commit|Unit|Input|Plan|Result 类聚合
      const paramType = (m.keyParam.split(':', 2)[1] ?? '').replace(/\s+/g, '');
      const isAggregateCommit =
        /^(commit|apply|commit[A-Z]|append[A-Z])/.test(m.method) &&
        /(Commit|Unit|Input|Plan|Result|Reversal|Revision)$/.test(paramType) &&
        !manual;

      entries.push({
        apiId: api.apiId,
        iface: m.iface,
        method: m.method,
        entity: m.entity === '?' ? 'manual' : m.entity,
        kind: resolved.kind,
        kindClass: resolved.kindClass,
        access: m.access,
        semantics: manual ? manual.semantics : semanticsOf(m.access, resolved.kindClass),
        keyParam: m.keyParam,
        ...(isAggregateCommit
          ? {
              // 占位 kind：明显不可写，逼 b 卡先拆解成底层实体
              kind: `__DECOMPOSE__:${paramType}`,
              needsDecomposition: true,
              decomposeInto: [],
              kindClass: 'K2-aggregate-commit' as KindClass,
              semantics: 'patch' as Semantics,
              note: `聚合提交（${paramType}）：事务内写多个实体，必须拆解为底层 kind；不得自成 kind`,
            }
          : {}),
        ...(manual ? { note: manual.note } : {}),
      });
    }
  }

  // 自检 1：同一 (apiId, 方法) 不应出现两条
  const seen = new Set<string>();
  for (const e of entries) {
    const k = `${e.apiId}::${e.iface}::${e.method}`;
    if (seen.has(k)) {
      console.error(`✗ 重复条目：${k}`);
      return 1;
    }
    seen.add(k);
  }

  // 自检 2：同一 kind 若有多个 api 的写入方，必须全是 patch
  const byKind = new Map<string, Entry[]>();
  for (const e of entries) byKind.set(e.kind, (byKind.get(e.kind) ?? []).concat(e));
  const violations: string[] = [];
  for (const [kind, list] of byKind) {
    const writers = list.filter((x) => x.semantics === 'replace' || x.semantics === 'patch');
    const apis = new Set(writers.map((x) => x.apiId));
    if (apis.size > 1 && writers.some((x) => x.semantics === 'replace')) {
      violations.push(`${kind}: ${[...apis].join(', ')} 共用 kind 但存在 replace 写（会覆盖其它 api 的字段）`);
    }
  }

  const summary = {
    methods: entries.length,
    kinds: byKind.size,
    by_class: {
      k1: entries.filter((e) => e.kindClass === 'K1-cross-cutting').length,
      k2: entries.filter((e) => e.kindClass === 'K2-shared-entity').length,
      k2_aggregate: entries.filter((e) => e.needsDecomposition).length,
      k3: entries.filter((e) => e.kindClass === 'K3-single-api').length,
    },
    shared_kinds: [...byKind.entries()].filter(([, l]) => new Set(l.map((x) => x.apiId)).size > 1)
      .map(([kind, l]) => ({ kind, apis: [...new Set(l.map((x) => x.apiId))], patch_writers: l.filter((x) => x.semantics === 'patch').length })),
    violations,
  };

  if (checkOnly) {
    console.log(JSON.stringify(summary, null, 2));
    return violations.length === 0 ? 0 : 1;
  }

  writeFileSync(OUT, JSON.stringify({
    generated_by: 'scripts/gen-entity-kinds.ts',
    note: 'kind 是记录集合的标识；K2 共享实体的写必须是 load→patch→CAS，禁止整条替换',
    summary,
    entries,
  }, null, 2) + '\n', 'utf8');

  console.log(`共 ${entries.length} 个 repo 方法 → ${byKind.size} 个 kind`);
  console.log(`  K1 横切（按 api 分）  ${summary.by_class.k1}`);
  console.log(`  K2 共享实体           ${summary.by_class.k2}`);
  console.log(`  K2 聚合提交（待拆解） ${summary.by_class.k2_aggregate}`);
  console.log(`  K3 单 api             ${summary.by_class.k3}`);
  console.log('\n== 跨 api 共享的 kind（写必须 patch）==');
  for (const s of summary.shared_kinds) {
    console.log(`  ${s.kind}  ← ${s.apis.join(', ')}  patch 写 ${s.patch_writers} 个`);
  }
  const decompose = entries.filter((e) => e.needsDecomposition);
  if (decompose.length > 0) {
    console.log('\n== 聚合提交（必须拆解成底层 kind，不能自成 kind）==');
    for (const e of decompose) console.log(`  ${e.apiId} :: ${e.method}(${(e.keyParam ?? '').split(':', 2)[1] ?? ''})`);
  }

  if (violations.length > 0) {
    console.log('\n✗ 自检失败：');
    for (const v of violations) console.log(`  ${v}`);
    return 1;
  }
  console.log('\n✓ 自检通过：没有「共享 kind 却整条替换」的写法');
  console.log(`输出：${OUT.replace(SERVER + '/', '')}`);
  return 0;
}

process.exit(main());
