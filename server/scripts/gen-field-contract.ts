#!/usr/bin/env tsx
/**
 * gen-field-contract.ts —— 步 9 项②：生成「kind → 必填字段」清单（A-1b）。
 *
 * 问题（评审 A-1b）：`records_data.doc` 是 JSONB，写进去什么全凭各卡自觉。
 * 21 条 repo 各写一遍校验必然漂移，且漂移是静默的（读出来才发现字段没了）。
 *
 * 做法：不手写清单，从**已有的两份机器产物**推：
 *   · src/db/entity-kinds.json  每个 (apiId, method) 的 kind + keyParam（载荷类型名）
 *   · handler 文件里的记录接口   载荷类型 → 非可选字段
 * 同一 kind 被多个类型写 → 取**交集**（宁可少要求，不可假红）。
 *
 * 输出：src/db/field-contract.generated.ts
 *   { contracts: { kind: { required: [...], types: [...], sources: [...] } }, unresolved: [...] }
 *
 * 用法：tsx scripts/gen-field-contract.ts [--check]
 *   --check  只校验现有 JSON 与代码一致（不一致 exit 1，供门禁用）
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..');
const SRC = join(SERVER, 'src');
const KINDS = join(SRC, 'db', 'entity-kinds.json');
const MANIFEST = join(SRC, 'http', 'handler-manifest.json');
// 产物是 .ts 而不是 .json：项目 tsconfig 没开 resolveJsonModule，
// 生成数据模块可以零运行时 IO、类型也不丢（与 entity-kinds 的内联常量同一思路）。
const OUT = join(SRC, 'db', 'field-contract.generated.ts');

interface KindEntry {
  apiId: string;
  iface: string;
  method: string;
  entity: string;
  kind: string;
  kindClass: string;
  access: string;
  semantics: string;
  keyParam: string;
}

/** 载荷类型名：`record:CeilingRecord` → CeilingRecord；标量返回 undefined。 */
function payloadTypeOf(keyParam: string): string | undefined {
  const m = /^[a-zA-Z]+:([A-Z][A-Za-z0-9_]*)$/.exec(keyParam ?? '');
  if (!m) return undefined;
  const name = m[1];
  if (/^(String|Number|Boolean|BigInt)$/.test(name)) return undefined;
  return name;
}

interface SigIndex {
  /** `${iface}.${method}` → 参数类型名列表（保持顺序） */
  get(iface: string, method: string): string[] | undefined;
}

/**
 * 方法签名索引：keyParam 只记「第一个参数」，写方法的载荷常在第 2/3 位
 * （`putIdempotency(key, record)`、`saveReceipt(key, receipt, draft)`），
 * 所以要回到签名里取「最后一个对象形态的参数」当载荷类型。
 */
function buildSigIndex(files: readonly string[]): SigIndex {
  const map = new Map<string, string[]>();
  for (const file of files) {
    let src: string;
    try {
      src = readFileSync(join(SERVER, file), 'utf8');
    } catch {
      continue;
    }
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    for (const stmt of sf.statements) {
      if (!ts.isInterfaceDeclaration(stmt)) continue;
      for (const m of stmt.members) {
        if (!ts.isMethodSignature(m)) continue;
        const params = m.parameters.map((p) => (p.type ? p.type.getText(sf) : 'any'));
        map.set(`${stmt.name.text}.${m.name.getText(sf)}`, params);
      }
    }
  }
  return { get: (iface, method) => map.get(`${iface}.${method}`) };
}

/** 从参数类型里挑载荷：最后一个 PascalCase 标识符类型（排除 Promise/Map 等容器）。 */
function lastRecordParam(params: readonly string[]): string | undefined {
  for (let i = params.length - 1; i >= 0; i -= 1) {
    const t = params[i].replace(/\s+/g, '');
    if (/^(string|number|boolean|bigint|unknown|any)$/.test(t)) continue;
    if (/^(ReadonlyArray|Array|Map|Set|Promise)</.test(t)) continue;
    if (/^[A-Z][A-Za-z0-9_]*$/.test(t)) return t;
  }
  return undefined;
}

interface Decl {
  file: string;
  required: string[];
  optional: string[];
}

const manifestEntries = (JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
  entries: Array<{ apiId: string; file: string; entry: string | null }>;
}).entries.filter((e) => e.entry);

/** 全库按接口名建索引（记录类型可能跨文件声明）。 */
function buildDeclIndex(): Map<string, Decl[]> {
  const index = new Map<string, Decl[]>();
  for (const e of manifestEntries) {
    if (!e.entry) continue;
    const abs = join(SERVER, e.file);
    let src: string;
    try {
      src = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const sf = ts.createSourceFile(e.file, src, ts.ScriptTarget.Latest, true);
    for (const stmt of sf.statements) {
      if (ts.isInterfaceDeclaration(stmt)) {
        const req: string[] = [];
        const opt: string[] = [];
        for (const m of stmt.members) {
          if (!ts.isPropertySignature(m)) continue;
          const name = m.name.getText(sf).replace(/^['"]|['"]$/g, '');
          if (m.questionToken) opt.push(name);
          else req.push(name);
        }
        const key = stmt.name.text;
        index.set(key, (index.get(key) ?? []).concat({ file: e.file, required: req, optional: opt }));
      } else if (ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
        const req: string[] = [];
        const opt: string[] = [];
        for (const m of stmt.type.members) {
          if (!ts.isPropertySignature(m)) continue;
          const name = m.name.getText(sf).replace(/^['"]|['"]$/g, '');
          if (m.questionToken) opt.push(name);
          else req.push(name);
        }
        const key = stmt.name.text;
        index.set(key, (index.get(key) ?? []).concat({ file: e.file, required: req, optional: opt }));
      }
    }
  }
  return index;
}

interface Contract {
  required: string[];
  types: string[];
  sources: string[];
}

function build(): { contracts: Record<string, Contract>; unresolved: string[]; stats: Record<string, number> } {
  const kinds = JSON.parse(readFileSync(KINDS, 'utf8')) as { entries: KindEntry[] };
  const decls = buildDeclIndex();
  const sigs = buildSigIndex([...new Set(manifestEntries.map((e) => e.file))]);
  const byKind = new Map<string, Contract>();
  const unresolved: string[] = [];
  const scalarWrites: string[] = [];
  const skipped: string[] = [];
  let writeEntries = 0;
  let resolvedEntries = 0;

  for (const e of kinds.entries) {
    // 聚合提交（__DECOMPOSE__:X）不是 doc 的 kind，是「一次提交拆成几条」的标记；
    // patch 语义的载荷是**局部**字段集（PieceControlPatch），
    // 拿它当必填会把完整写入误判成缺字段（假红）。两类都不进契约表。
    if (e.kind.startsWith('__DECOMPOSE__') || e.semantics === 'patch') {
      skipped.push(`${e.apiId}.${e.method} → ${e.kind}（${e.semantics}）`);
      continue;
    }
    if (!['write', 'replace', 'insert', 'probe'].includes(e.semantics) && e.access !== 'write') continue;
    writeEntries += 1;
    const params = sigs.get(e.iface, e.method) ?? [];
    // ① keyParam 自带载荷类型优先；② 否则回签名里取最后一个记录参数
    const type = payloadTypeOf(e.keyParam) ?? lastRecordParam(params);
    if (!type) {
      // 标量写（CAS / 存在性探测 / 版本推进）：只带参数不带记录，属正常，不算未推到
      scalarWrites.push(`${e.apiId}.${e.method}(${params.join(', ')})`);
      if (!byKind.has(e.kind)) byKind.set(e.kind, { required: [], types: [], sources: [] });
      continue;
    }
    const found = decls.get(type);
    if (!found || found.length === 0) {
      unresolved.push(`${e.apiId}.${e.method} → ${type}`);
      if (!byKind.has(e.kind)) byKind.set(e.kind, { required: [], types: [], sources: [] });
      continue;
    }
    resolvedEntries += 1;
    const cur = byKind.get(e.kind) ?? { required: [], types: [], sources: [] };
    // 同名类型在多个 handler 里各声明一份（MoldRecord 有 3 份），必须取**交集**：
    // 并集会要求「只有 retire 那份才有的 retiredAt」，完整写入被误判（假红）。
    const req = [...new Set(
      found
        .map((d) => new Set(d.required))
        .reduce<Set<string>>((acc, cur2) => new Set([...acc].filter((f) => cur2.has(f))),
          new Set(found[0].required)),
    )].sort();
    cur.required = cur.required.length === 0 && cur.types.length === 0
      ? req
      : cur.required.filter((f) => req.includes(f)); // 交集：同 kind 多类型时只留共有的
    cur.types = [...new Set(cur.types.concat(found.map(() => type)))].sort();
    cur.sources = [...new Set(cur.sources.concat(found.map((d) => d.file)))].sort();
    byKind.set(e.kind, cur);
  }

  const contracts = Object.fromEntries([...byKind.entries()].sort(([a], [b]) => a.localeCompare(b)));
  return {
    contracts,
    unresolved,
    scalarWrites,
    skipped,
    stats: {
      entities: kinds.entries.length,
      write_entries: writeEntries,
      resolved_entries: resolvedEntries,
      scalar_writes: scalarWrites.length,
      skipped: skipped.length,
      kinds: Object.keys(contracts).length,
      kinds_with_required: Object.values(contracts).filter((c) => c.required.length > 0).length,
    },
  };
}

function main(): void {
  const check = process.argv.includes('--check');
  const { contracts, unresolved, scalarWrites, skipped, stats } = build();
  const lines: string[] = [];
  lines.push('// AUTO-GENERATED by scripts/gen-field-contract.ts —— 不要手改。');
  lines.push('// 用途：kind → 写入前必填字段（评审 A-1b）。required 为空 = 载荷类型没推到，不是「无要求」。');
  lines.push('');
  lines.push('export interface FieldContractEntry {');
  lines.push('  readonly required: readonly string[];');
  lines.push('  readonly types: readonly string[];');
  lines.push('  readonly sources: readonly string[];');
  lines.push('}');
  lines.push('');
  lines.push('export const FIELD_CONTRACT_SUMMARY = ' + JSON.stringify({ ...stats, unresolved_count: unresolved.length }, null, 2) + ' as const;');
  lines.push('');
  lines.push('export const FIELD_CONTRACT_UNRESOLVED: readonly string[] = ' + JSON.stringify(unresolved, null, 2) + ';');
  lines.push('');
  lines.push('export const FIELD_CONTRACT_SCALAR_WRITES: readonly string[] = ' + JSON.stringify(scalarWrites, null, 2) + ';');
  lines.push('');
  lines.push('export const FIELD_CONTRACTS: Readonly<Record<string, FieldContractEntry>> = {');
  for (const [kind, c] of Object.entries(contracts)) {
    lines.push(`  ${JSON.stringify(kind)}: {`);
    lines.push(`    required: ${JSON.stringify(c.required)},`);
    lines.push(`    types: ${JSON.stringify(c.types)},`);
    lines.push(`    sources: ${JSON.stringify(c.sources)},`);
    lines.push('  },');
  }
  lines.push('};');
  lines.push('');
  const text = lines.join('\n');

  if (check) {
    let cur = '';
    try {
      cur = readFileSync(OUT, 'utf8');
    } catch {
      console.error('✗ field-contract.generated.ts 不存在，先跑 tsx scripts/gen-field-contract.ts');
      process.exit(1);
    }
    if (cur !== text) {
      console.error('✗ field-contract.generated.ts 与代码不一致（kind/字段变了），重跑生成器');
      process.exit(1);
    }
    console.log(
      `✓ 字段契约与代码一致（${stats.kinds} kind / ${stats.kinds_with_required} 有必填 / ${unresolved.length} 未推到 / ${scalarWrites.length} 标量写）`,
    );
    return;
  }

  writeFileSync(OUT, text, 'utf8');
  console.log(
    `✓ ${OUT}\n  kind ${stats.kinds} 个，其中 ${stats.kinds_with_required} 个有必填字段；` +
      `write 条目 ${stats.write_entries}，推到类型 ${stats.resolved_entries}，` +
      `标量写 ${scalarWrites.length}，未推到 ${unresolved.length}`,
  );
  for (const u of unresolved.slice(0, 15)) console.log(`  · ${u}`);
}

main();
