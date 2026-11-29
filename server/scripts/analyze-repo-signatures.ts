#!/usr/bin/env tsx
/**
 * analyze-repo-signatures.ts —— 步 4：repo 方法签名聚类（评审 B-2）。
 *
 * 目的：判断 22 条通用批能否用**一个** Proxy 工厂吃掉（a-01 的 1.5 人日前提）。
 * 判据：
 *   · 按「动词 × 参数个数 × 首参形态(标量/对象) × 返回形态」聚簇
 *   · 簇数 ≤2  → Proxy 分派成立
 *   · 簇数 ≥4  → a-01 要拆卡，部分方法得写专用适配
 *
 * 只读分析，不改任何代码。
 *
 * 用法：tsx scripts/analyze-repo-signatures.ts [--all]
 *   --all  分析全部 43 条（默认只分析 22 条通用批）
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..');
const NEEDS = join(SERVER, 'src', 'http', 'needs-repository.json');
const MANIFEST = join(SERVER, 'src', 'http', 'handler-manifest.json');

/** 22 条通用批（a-01 的范围）。 */
const GENERIC = new Set([
  'master.department.createDraft', 'master.equipment.createDraft', 'master.legalEntity.createDraft',
  'mold.approveMaintenanceRequest', 'mold.createMaintenanceRequest', 'mold.receiveCustodyTransfer',
  'mold.recordMaintenanceExpense', 'mold.restoreQualified', 'mold.retire',
  'production.releaseOrder', 'purchase.order.createDraft',
  'quality.consumerSelection.get', 'quality.grantPieceRelease', 'quality.openInspection',
  'quality.publishDraftPlan',
  'rule.energyMeter.createDraft', 'rule.sharedAllocation.createDraft', 'rule.simulateDraft',
  'simulation.profileRegistration.createDraft', 'supplier.agreement.createDraft',
  'transport.event.record', 'transport.route.createDraft',
]);

type Verb = 'read' | 'write' | 'insert' | 'has' | 'list' | 'delete' | 'count' | 'other';

function verbOf(name: string): Verb {
  if (/^(find|get|load|read)/.test(name)) return 'read';
  if (/^(save|put|upsert|persist|commit|set)/.test(name)) return 'write';
  if (/^(insert|create|add|seed|register)/.test(name)) return 'insert';
  if (/^(has|exists)/.test(name)) return 'has';
  if (/^(list|query|all|scan|search)/.test(name)) return 'list';
  if (/^(delete|remove)/.test(name)) return 'delete';
  if (/^(count)/.test(name)) return 'count';
  return 'other';
}

/** 把 TS 类型文本归一到原子形态：标量 / 对象 / 数组 / 函数 / unknown。 */
function shapeOf(typeText: string | undefined): string {
  if (!typeText) return 'unknown';
  const t = typeText.replace(/\s+/g, '');
  if (/^Promise<|^ReadonlyArray<|^Array</.test(t)) {
    const inner = t.replace(/^Promise</, '').replace(/>$/, '');
    return `P(${shapeOf(inner)})`;
  }
  if (/^(string|number|boolean|bigint)$/.test(t)) return 'scalar';
  if (/\[\]$/.test(t) || /^Array</.test(t)) return 'array';
  if (/=>/.test(t)) return 'fn';
  if (/^(void|undefined|null)$/.test(t)) return 'void';
  return 'object';
}

interface Sig {
  apiId: string;
  iface: string;
  method: string;
  verb: Verb;
  arity: number;
  firstShape: string;
  retShape: string;
  raw: string;
}

function collect(apiId: string, file: string, acc: Sig[]): void {
  const src = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  for (const stmt of sf.statements) {
    if (!ts.isInterfaceDeclaration(stmt)) continue;
    const iface = stmt.name.text;
    if (!/(Repo|Repository|Store|Gateway)$/.test(iface)) continue;
    for (const m of stmt.members) {
      if (!ts.isMethodSignature(m)) continue;
      const method = m.name.getText(sf);
      const params = m.parameters.map((p) => (p.type ? p.type.getText(sf) : undefined));
      acc.push({
        apiId,
        iface,
        method,
        verb: verbOf(method),
        arity: m.parameters.length,
        firstShape: params.length > 0 ? shapeOf(params[0]) : 'none',
        retShape: shapeOf(m.type?.getText(sf)),
        raw: `${method}(${params.map((p) => p ?? 'any').join(', ')})`,
      });
    }
  }
}

function main(): void {
  const all = process.argv.includes('--all');
  const needs = JSON.parse(readFileSync(NEEDS, 'utf8')) as { by_deps: Array<{ apiId: string }> };
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { entries: Array<{ apiId: string; file: string; entry: string | null }> };
  const fileOf = new Map(manifest.entries.filter((e) => e.entry).map((e) => [e.apiId, e.file]));

  const targets = needs.by_deps.map((d) => d.apiId).filter((id) => all || GENERIC.has(id));
  const sigs: Sig[] = [];
  for (const id of targets) {
    const f = fileOf.get(id);
    if (!f) continue;
    collect(id, join(SERVER, f), sigs);
  }

  console.log(`分析范围：${targets.length} 条 api（${all ? '全部 43' : '22 条通用批'}），提取 ${sigs.length} 个 repo 方法\n`);

  // 动词分布
  const byVerb = new Map<Verb, number>();
  for (const s of sigs) byVerb.set(s.verb, (byVerb.get(s.verb) ?? 0) + 1);
  console.log('== 动词分布 ==');
  for (const [v, n] of [...byVerb.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${v.padEnd(8)} ${n}`);

  // 簇：动词 × 参数个数 × 首参形态 × 返回形态
  const clusters = new Map<string, Sig[]>();
  for (const s of sigs) {
    const key = `${s.verb}|arity=${s.arity}|first=${s.firstShape}|ret=${s.retShape}`;
    clusters.set(key, (clusters.get(key) ?? []).concat(s));
  }
  console.log(`\n== 簇（动词×参数个数×首参形态×返回形态）== 共 ${clusters.size} 个`);
  for (const [k, v] of [...clusters.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${String(v.length).padStart(3)}  ${k}`);
    const samples = v.slice(0, 2).map((x) => `${x.apiId.split('.').slice(-1)[0]}.${x.method}`);
    console.log(`       e.g. ${samples.join(', ')}`);
  }

  // 判定
  const n = clusters.size;
  console.log('\n== 判定 ==');
  if (n <= 2) console.log(`  ✓ ${n} 簇 ≤2 → Proxy 单工厂成立，a-01 按 1.5 人日走`);
  else if (n <= 3) console.log(`  ~ ${n} 簇 → Proxy 可行，但需要 ${n} 条分派分支，a-01 上浮到 2 人日`);
  else console.log(`  ✗ ${n} 簇 ≥4 → Proxy 方案不成立，需拆卡或写专用适配，a-01 重估`);

  // 首参形态分布（决定 key 怎么取）
  console.log('\n== 首参形态（决定 key 提取方式）==');
  const byFirst = new Map<string, number>();
  for (const s of sigs) byFirst.set(s.firstShape, (byFirst.get(s.firstShape) ?? 0) + 1);
  for (const [k, v] of [...byFirst.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(10)} ${v}`);
}

main();
