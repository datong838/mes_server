#!/usr/bin/env tsx
/**
 * gen-repo-dispatch-spec.ts —— 生成通用 adapter 的分派规格（a-01 的输入）。
 *
 * 为什么要有它：a-01 的 Proxy 不能"按方法名前缀猜"就完事。
 * 实测（步 4）真实签名有 73 个方法、12 种形状，其中：
 *   · 读方法的键可能是 1 个或 2 个位置参数（`findReceipt(key)` / `findDraft(tenantId, draftId)`）
 *   · 写方法的键可能在载荷字段里（`saveDraft(record)`），也可能在前面（`saveReceipt(key, receipt)`）
 *   · 同一条 API 的 molds / receipts / dependencies 是**三个独立命名空间**（mold.retire 有两个 save）
 * 这些都不能猜——猜错就是"写 A 键、读 B 键"，接口照样 2xx，数据读不回来。
 *
 * 所以规则外置成**生成的数据**：
 *   输入：src/db/entity-kinds.json（kind 归属，已由 gen-entity-kinds 产出）
 *         handler 的 deps 接口（iface → 依赖字段名 depsKey）
 *         方法签名（参数个数/类型，决定键怎么取）
 *   输出：src/db/repo-dispatch-spec.generated.ts
 *
 * 用法：
 *   tsx scripts/gen-repo-dispatch-spec.ts
 *   tsx scripts/gen-repo-dispatch-spec.ts --check   # 与代码不一致则 exit 1（门禁用）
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
// 产物是 .ts 不是 .json：tsconfig 没开 resolveJsonModule（NodeNext + 无该 flag），
// JSON import 会直接编译不过；生成数据模块零运行时 IO，且类型不丢。
const OUT = join(SRC, 'db', 'repo-dispatch-spec.generated.ts');

type Op = 'read' | 'write' | 'insert' | 'insertIfAbsent' | 'has' | 'list' | 'count' | 'delete' | 'cas' | 'version';

interface Entry {
  kind: string;
  op: Op;
  /** 键的取法：arg0/arg1… = 位置参数；rec:field = 载荷里的字段；composite = 多个位置参数拼接 */
  key: string[];
  /** 写操作的载荷取法：argN 或 last */
  payload?: string;
  /** 需要专用适配（spec 表达不了），值为适配器名 */
  special?: string;
}

/** 方法名 → 操作。与 a-01 accept 的 7 原语一一对应。 */
function opOf(method: string): Op | undefined {
  if (/^(find|get|load|read)/.test(method)) return 'read';
  if (/^(save|put|upsert|persist|commit|set)/.test(method)) return 'write';
  if (/^(insert|create|add|seed|register)/.test(method)) return 'insert';
  if (/^(has|exists)/.test(method)) return 'has';
  if (/^(list|query|all|scan|search)/.test(method)) return 'list';
  if (/^count/.test(method)) return 'count';
  if (/^(delete|remove)/.test(method)) return 'delete';
  return undefined;
}

/** 载荷主键字段的候选名（与 json-store.resolveRecordKey 的约定一致）。 */
// 顺序即优先级：实体主键在前，事件/幂等键在后（同一记录里两者都有时取实体主键）
const KEY_FIELDS = [
  'id', 'moldId', 'draftId', 'pieceId', 'inspectionId', 'transferId', 'ruleId', 'objectId',
  'receiptId', 'snapshotId', 'reportId', 'approvalRef', 'conservationId', 'ceilingId',
  'idempotencyKey', 'code', 'key',
];

function isScalar(t: string | undefined): boolean {
  if (!t) return false;
  const s = t.replace(/\s+/g, '');
  return /^(string|number|boolean|bigint)$/.test(s);
}

function build(): { entries: Record<string, Entry>; stats: Record<string, number> } {
  const kinds = JSON.parse(readFileSync(KINDS, 'utf8')) as {
    entries: Array<{ apiId: string; iface: string; method: string; kind: string; keyParam: string; access: string; semantics: string }>;
  };
  const manifest = (JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
    entries: Array<{ apiId: string; file: string; entry: string | null }>;
  }).entries.filter((e) => e.entry);

  // apiId → { iface → depsKey }（依赖字段名就是命名空间）
  const ifaceToDep = new Map<string, Map<string, string>>();
  // apiId → { iface.method → 参数类型列表 }
  const sigs = new Map<string, Map<string, string[]>>();

  for (const m of manifest) {
    const file = join(SERVER, m.file);
    let src: string;
    try {
      src = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const sf = ts.createSourceFile(m.file, src, ts.ScriptTarget.Latest, true);
    const decls = new Map<string, ts.InterfaceDeclaration>();
    for (const st of sf.statements) if (ts.isInterfaceDeclaration(st)) decls.set(st.name.text, st);

    // 依赖字段 → 类型名：把每个 interface 的 property 收进来，取 type 文本
    const depMap = new Map<string, string>();
    for (const iface of decls.values()) {
      for (const mem of iface.members) {
        if (!ts.isPropertySignature(mem)) continue;
        const t = mem.type?.getText(sf).replace(/\s+/g, '');
        if (!t) continue;
        depMap.set(t, mem.name.getText(sf));
      }
    }
    ifaceToDep.set(m.apiId, depMap);

    const sigMap = new Map<string, string[]>();
    for (const iface of decls.values()) {
      for (const mem of iface.members) {
        if (!ts.isMethodSignature(mem)) continue;
        const params = mem.parameters.map((p) => (p.type ? p.type.getText(sf) : 'any'));
        sigMap.set(`${iface.name.text}.${mem.name.getText(sf)}`, params);
      }
    }
    sigs.set(m.apiId, sigMap);
  }

  const entries: Record<string, Entry> = {};
  const stats = { total: 0, special: 0, noOp: 0, keyFromRecord: 0 };

  for (const e of kinds.entries) {
    if (e.kind.startsWith('__DECOMPOSE__')) continue;
    const params = sigs.get(e.apiId)?.get(`${e.iface}.${e.method}`) ?? [];
    const depsKey = ifaceToDep.get(e.apiId)?.get(e.iface) ?? e.iface;
    const route = `${e.apiId}#${depsKey}#${e.method}`;

    // ---- 专用适配（spec 表达不了的，见方案 §3.3.10 一）----
    if (e.method === 'saveReceipt' && e.apiId === 'master.department.createDraft') {
      entries[route] = { kind: e.kind, op: 'write', key: ['arg0'], payload: 'arg1', special: 'double-write' };
      stats.special += 1;
      continue;
    }
    if (e.apiId === 'mold.retire' && /^check(Approval|Evidence|Policy)$/.test(e.method)) {
      entries[route] = { kind: e.kind, op: 'has', key: ['rec:approvalRef'], special: 'gateway-check' };
      stats.special += 1;
      continue;
    }
    if (e.apiId === 'quality.openInspection' && e.method === 'updateDraftVersion') {
      entries[route] = { kind: e.kind, op: 'cas', key: ['arg0'], special: 'cas-bool' };
      stats.special += 1;
      continue;
    }

    const op = opOf(e.method);
    if (op === undefined) {
      stats.noOp += 1;
      continue;
    }

    // ---- 键：位置参数（读） / 载荷字段（写对象） / 位置参数+载荷（写复合）----
    let key: string[];
    let payload: string | undefined;

    if (op === 'read' || op === 'has' || op === 'version') {
      key = params.map((_p, i) => `arg${i}`);
      if (key.length === 0) key = ['arg0'];
    } else if (op === 'write' || op === 'insert') {
      const last = params.length - 1;
      if (last >= 1) {
        // save(key..., record)：前面全是键，最后一个是载荷
        key = params.slice(0, last).map((_p, i) => `arg${i}`);
        payload = `arg${last}`;
      } else {
        // save(record)：键在载荷里
        key = KEY_FIELDS.map((f) => `rec:${f}`);
        payload = 'arg0';
        stats.keyFromRecord += 1;
      }
    } else {
      key = [];
    }

    if (op === 'insert' && e.method === 'insertIfAbsent') {
      entries[route] = { kind: e.kind, op: 'insertIfAbsent', key, payload };
    } else if (e.method === 'getObjectVersion') {
      entries[route] = { kind: e.kind, op: 'version', key };
    } else {
      entries[route] = { kind: e.kind, op, key, ...(payload ? { payload } : {}) };
    }
    stats.total += 1;
  }

  // ---- kind 归一（2026-11-29 17:35 实测的必要修正）----
  // entity-kinds 按"方法名 → 实体"推导，同一个存储对象可能被推成两个 kind：
  //   department.findReceipt → commandReceipt:...   vs   saveReceipt → receipt:...
  // 于是"写进 receipt、读 commandReceipt"，永远读不回（接口还 2xx）。
  // 规则：同一 (apiId, depsKey) 下、**实体词相同**（'command' 前缀视为同一词）的方法，
  // 统一到**写方法**的 kind；读方法跟着写走。不同实体词（draft / validationReport）不合并。
  const groups = new Map<string, string[]>();
  const entityWord = (kind: string) => kind.split(':')[0].replace(/^command/, '').toLowerCase();
  for (const [route, e] of Object.entries(entries)) {
    const [apiId, depsKey] = route.split('#');
    const g = `${apiId}#${depsKey}#${entityWord(e.kind)}`;
    groups.set(g, (groups.get(g) ?? []).concat(route));
  }
  let unified = 0;
  for (const routes of groups.values()) {
    const kindsUsed = new Set(routes.map((r) => entries[r].kind));
    if (kindsUsed.size <= 1) continue;
    const writer = routes.find((r) => ['write', 'insert', 'insertIfAbsent'].includes(entries[r].op));
    const target = entries[writer ?? routes[0]].kind;
    for (const r of routes) {
      if (entries[r].kind !== target) {
        entries[r].kind = target;
        unified += 1;
      }
    }
  }
  stats.unified = unified;

  return { entries, stats };
}

function main(): void {
  const check = process.argv.includes('--check');
  const { entries, stats } = build();
  const lines: string[] = [];
  lines.push('// AUTO-GENERATED by scripts/gen-repo-dispatch-spec.ts —— 不要手改。');
  lines.push('// 键 = `${apiId}#${depsKey}#${method}`；op 是 7 原语；special 是 spec 表达不了的专用适配。');
  lines.push('');
  lines.push('export type RepoDispatchOp =');
  lines.push("  | 'read' | 'write' | 'insert' | 'insertIfAbsent' | 'has' | 'list' | 'count' | 'delete' | 'cas' | 'version';");
  lines.push('');
  lines.push('export interface RepoDispatchEntryGenerated {');
  lines.push('  readonly kind: string;');
  lines.push('  readonly op: RepoDispatchOp;');
  lines.push('  readonly key: readonly string[];');
  lines.push('  readonly payload?: string;');
  lines.push("  readonly special?: 'double-write' | 'gateway-check' | 'cas-bool';");
  lines.push('}');
  lines.push('');
  lines.push('export const DISPATCH_SUMMARY = ' + JSON.stringify({ ...stats, routes: Object.keys(entries).length }, null, 2) + ' as const;');
  lines.push('');
  lines.push('export const DISPATCH_SPEC: Readonly<Record<string, RepoDispatchEntryGenerated>> = {');
  for (const [route, e] of Object.entries(entries)) {
    const parts = [`kind: ${JSON.stringify(e.kind)}`, `op: ${JSON.stringify(e.op)}`, `key: ${JSON.stringify(e.key)}`];
    if (e.payload) parts.push(`payload: ${JSON.stringify(e.payload)}`);
    if (e.special) parts.push(`special: ${JSON.stringify(e.special)}`);
    lines.push(`  ${JSON.stringify(route)}: { ${parts.join(', ')} },`);
  }
  lines.push('};');
  lines.push('');
  const text = lines.join('\n');

  if (check) {
    let cur = '';
    try {
      cur = readFileSync(OUT, 'utf8');
    } catch {
      console.error('✗ repo-dispatch-spec.generated.ts 不存在，先跑生成器');
      process.exit(1);
    }
    if (cur !== text) {
      console.error('✗ 分派规格与代码不一致（entity-kinds 或签名变了），重跑生成器');
      process.exit(1);
    }
    console.log(`✓ 分派规格与代码一致（${Object.keys(entries).length} 条 route）`);
    return;
  }
  writeFileSync(OUT, text, 'utf8');
  console.log(
    `✓ ${OUT}\n  route ${Object.keys(entries).length} 条：通用 ${stats.total} / 专用适配 ${stats.special} / 未归类方法 ${stats.noOp}`,
  );
}

main();
