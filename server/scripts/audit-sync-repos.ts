#!/usr/bin/env tsx
/**
 * audit-sync-repos.ts —— 同步 repo 接口审计与门禁（M3 步 4 根因产物）。
 *
 * 背景（2026-11-29 实测）：43 条需接库的 api 里，18 个的 repo 接口是**同步签名**
 * （`getDraft(id): DraftRecord | undefined`、`saveDraft(r): void`），且调用点一个
 * `await` 都没有。PG 无法同步返回，所以这些接口必须 async 化——这是 M3 能否真正
 * 落库的前提，不是风格问题。
 *
 * 本脚本把「谁要改、改几处、哪几处 tsc 抓不到」变成机器可查的清单，并提供门禁：
 *   --gate   仍有同步方法（或未审计的危险调用点）→ exit 1
 *
 * 只读分析，不改任何代码。
 *
 * 用法：
 *   tsx scripts/audit-sync-repos.ts                  # 打印报告 + 写 worklist JSON
 *   tsx scripts/audit-sync-repos.ts --gate           # 门禁：不同步即红
 *   tsx scripts/audit-sync-repos.ts --json           # 只输出 JSON（给流水线用）
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..');
const NEEDS = join(SERVER, 'src', 'http', 'needs-repository.json');
const MANIFEST = join(SERVER, 'src', 'http', 'handler-manifest.json');
const OUT_DIR = join(SERVER, 'scripts', 'out');
const OUT = join(OUT_DIR, 'sync-repo-worklist.json');

/** a-01 承担的通用批（其余为 b 卡定制批）。 */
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

interface MethodAudit {
  iface: string;
  method: string;
  /** 原始返回类型文本（压缩空白）。 */
  returns: string;
  /** 该返回形态是否 tsc 能抓到「忘了 await」——boolean/void/undefined 抓不到。 */
  tscBlind: boolean;
  /** 本文件内该方法的调用点总数（不含接口声明）。 */
  calls: number;
  /** 已 await 的调用点。 */
  awaited: number;
  /** 未 await 的调用点。 */
  unawaited: number;
  /** 未 await 且出现在条件/取反/三元里的行号（最危险：静默恒真）。 */
  dangerousLines: number[];
}

interface ApiAudit {
  apiId: string;
  batch: 'generic' | 'custom';
  file: string;
  interfaces: string[];
  syncMethods: MethodAudit[];
  asyncMethods: number;
  /** 本 api 需要补 await 的调用点总数。 */
  unawaitedTotal: number;
  /** 本 api 的 tsc 盲区调用点总数。 */
  blindTotal: number;
}

/** 判断返回类型是否为 Promise（含 Promise<void> / Promise<T>）。 */
function isPromise(ret: string): boolean {
  return /^(Promise|Thenable)</.test(ret);
}

/** 压缩类型文本：去空白、去换行。 */
function compact(s: string): string {
  return s.replace(/\s+/g, '');
}

/**
 * 统计某方法在本文件里的调用点。
 * 判据：`<expr>.method(` 形式；若前面 12 字符内出现 `await` 视为已 await。
 * 排除 interface 里的方法签名本身（签名没有 `.` 前缀，所以天然不匹配）。
 */
function auditCalls(src: string, method: string): { calls: number; awaited: number; unawaited: number; dangerousLines: number[] } {
  const esc = method.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 允许跨行：`await repo\n  .method(`
  const re = new RegExp(`(await\\s+)?[A-Za-z_$][\\w$]*(?:\\s*\\.\\s*[A-Za-z_$][\\w$]*)*\\s*\\.\\s*${esc}\\s*\\(`, 'g');
  let calls = 0;
  let awaited = 0;
  const hits: Array<{ index: number; awaited: boolean }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    calls += 1;
    const isAwait = Boolean(m[1]);
    if (isAwait) awaited += 1;
    hits.push({ index: m.index, awaited: isAwait });
  }

  // 对未 await 的调用点，判断是否处在条件表达式语境（if/while/!/&&/||/?:）
  const dangerousLines: number[] = [];
  for (const h of hits) {
    if (h.awaited) continue;
    const before = src.slice(Math.max(0, h.index - 80), h.index);
    const line = src.slice(0, h.index).split('\n').length;
    // 同一行或紧邻 80 字符内出现条件关键字/取反
    const inCond = /(if\s*\([^)]*|while\s*\([^)]*|![^=]|\?\s*[^:]*|&&\s*|\|\|\s*)$/.test(before);
    if (inCond) dangerousLines.push(line);
  }
  return { calls, awaited, unawaited: calls - awaited, dangerousLines };
}

function auditApi(apiId: string, file: string): ApiAudit {
  const full = join(SERVER, file);
  const src = readFileSync(full, 'utf8');
  const sf = ts.createSourceFile(full, src, ts.ScriptTarget.Latest, true);
  const interfaces: string[] = [];
  const syncMethods: MethodAudit[] = [];
  let asyncMethods = 0;

  for (const stmt of sf.statements) {
    if (!ts.isInterfaceDeclaration(stmt)) continue;
    const iface = stmt.name.text;
    if (!/(Repo|Repository|Store|Gateway)$/.test(iface)) continue;
    interfaces.push(iface);
    for (const m of stmt.members) {
      if (!ts.isMethodSignature(m)) continue;
      const method = m.name.getText(sf);
      const returns = compact(m.type?.getText(sf) ?? 'any');
      if (isPromise(returns)) {
        asyncMethods += 1;
        continue;
      }
      const c = auditCalls(src, method);
      syncMethods.push({
        iface,
        method,
        returns,
        tscBlind: /^(boolean|void|undefined|null)$/.test(returns),
        ...c,
      });
    }
  }

  return {
    apiId,
    batch: GENERIC.has(apiId) ? 'generic' : 'custom',
    file,
    interfaces,
    syncMethods,
    asyncMethods,
    unawaitedTotal: syncMethods.reduce((s, x) => s + x.unawaited, 0),
    blindTotal: syncMethods.filter((x) => x.tscBlind).reduce((s, x) => s + x.unawaited, 0),
  };
}

/**
 * 收集一个 handler 文件里所有 repo 类接口的方法名（不论同步/异步）。
 * 用于在测试里识别「对 repo 的调用」——这些方法自 M3 起都返回 Promise。
 */
function repoMethodNames(file: string): Set<string> {
  const full = join(SERVER, file);
  if (!existsSync(full)) return new Set();
  const sf = ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isInterfaceDeclaration(stmt)) continue;
    if (!/(Repo|Repository|Store|Gateway)$/.test(stmt.name.text)) continue;
    for (const m of stmt.members) {
      if (ts.isMethodSignature(m)) names.add(m.name.getText(sf));
    }
  }
  return names;
}

interface TestHit { file: string; line: number; code: string }

/**
 * 扫描同目录测试文件里的**断言盲区**：`expect(repo.findX(...)).toBe(...)`。
 *
 * 为什么单独查：`expect()` 的实参是 any，把 Promise 传给 toBe/toHaveLength 时
 * tsc 不报错，只有运行时才露馅（实测踩过三次：correctCustodyRecord /
 * sharedAllocation / sampling_sharing）。这类必须机器扫，不能靠"测试绿了"。
 */
function scanTestAssertions(dir: string, names: Set<string>): TestHit[] {
  const hits: TestHit[] = [];
  const abs = join(SERVER, dir);
  if (!existsSync(abs) || names.size === 0) return hits;
  const recvRe = /\b(?:repo|store|repository|deps\.repo|deps\.store|this\.repo|this\.store)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  for (const entry of readdirSync(abs)) {
    if (!/\.test\.ts$/.test(entry)) continue;
    const rel = join(dir, entry);
    const lines = readFileSync(join(SERVER, rel), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/expect\s*\(/.test(line)) return;
      if (/\bawait\b/.test(line)) return;
      recvRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = recvRe.exec(line)) !== null) {
        if (names.has(m[1])) {
          hits.push({ file: rel, line: i + 1, code: line.trim().slice(0, 120) });
          break;
        }
      }
    });
  }
  return hits;
}

function main(): number {
  const gate = process.argv.includes('--gate');
  const jsonOnly = process.argv.includes('--json');
  const needs = JSON.parse(readFileSync(NEEDS, 'utf8')) as { by_deps: Array<{ apiId: string }> };
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
    entries: Array<{ apiId: string; file: string; entry: string | null }>;
  };
  const fileOf = new Map(manifest.entries.filter((e) => e.entry).map((e) => [e.apiId, e.file]));

  const audits: ApiAudit[] = [];
  const missing: string[] = [];
  for (const d of needs.by_deps) {
    const f = fileOf.get(d.apiId);
    if (!f) {
      missing.push(d.apiId);
      continue;
    }
    audits.push(auditApi(d.apiId, f));
  }

  // 测试侧断言盲区：按目录聚合 repo 方法名后扫描
  const namesByDir = new Map<string, Set<string>>();
  for (const a of audits) {
    const dir = a.file.replace(/\/[^/]+$/, '');
    const set = namesByDir.get(dir) ?? new Set<string>();
    for (const n of repoMethodNames(a.file)) set.add(n);
    namesByDir.set(dir, set);
  }
  const testHits: TestHit[] = [];
  for (const [dir, names] of namesByDir) testHits.push(...scanTestAssertions(dir, names));

  const dirty = audits.filter((a) => a.syncMethods.length > 0).sort((a, b) => b.unawaitedTotal - a.unawaitedTotal);
  const clean = audits.filter((a) => a.syncMethods.length === 0);
  const syncTotal = dirty.reduce((s, a) => s + a.syncMethods.length, 0);
  const unawaitedTotal = dirty.reduce((s, a) => s + a.unawaitedTotal, 0);
  const blindTotal = dirty.reduce((s, a) => s + a.blindTotal, 0);
  const dangerousLines = dirty.reduce((s, a) => s + a.syncMethods.reduce((t, m) => t + m.dangerousLines.length, 0), 0);

  const report = {
    generated_by: 'scripts/audit-sync-repos.ts',
    generated_at: new Date().toISOString(),
    scope: { apis: audits.length, missing },
    summary: {
      apis_with_sync: dirty.length,
      apis_clean: clean.length,
      sync_methods: syncTotal,
      unawaited_calls: unawaitedTotal,
      tsc_blind_calls: blindTotal,
      dangerous_cond_sites: dangerousLines,
      test_assertions_unawaited: testHits.length,
      generic_dirty: dirty.filter((a) => a.batch === 'generic').length,
      custom_dirty: dirty.filter((a) => a.batch === 'custom').length,
    },
    test_assertion_hits: testHits,
    apis: audits,
  };

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8');

  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
    return gate && syncTotal > 0 ? 1 : 0;
  }

  console.log(`审计范围：${audits.length} 条需接库 api${missing.length ? `（${missing.length} 条找不到 handler）` : ''}\n`);
  console.log('== 总账 ==');
  console.log(`  接口是同步的 api      ${dirty.length} / ${audits.length}  （通用批 ${report.summary.generic_dirty} / 定制批 ${report.summary.custom_dirty}）`);
  console.log(`  已是异步（无需改）    ${clean.length}`);
  console.log(`  同步方法总数          ${syncTotal}`);
  console.log(`  需要补 await 的调用点 ${unawaitedTotal}`);
  console.log(`  tsc 抓不到的盲区      ${blindTotal}（boolean/void 返回，把 Promise 当值用不报错）`);
  console.log(`  条件语境里的危险点    ${dangerousLines}（未 await 且用作 if/!/&& 条件 → 恒真）`);
  console.log(`  测试断言盲区          ${testHits.length}（expect(repo.x()) 未 await：tsc 不报，只有运行时露馅）`);

  if (dirty.length > 0) {
    console.log('\n== 待改清单（按未 await 调用点降序）==');
    for (const a of dirty) {
      console.log(`\n  ${a.apiId}  [${a.batch}]  ${a.file}`);
      console.log(`    接口 ${a.interfaces.join(', ')}｜同步 ${a.syncMethods.length} / 已异步 ${a.asyncMethods}｜未 await ${a.unawaitedTotal}｜盲区 ${a.blindTotal}`);
      for (const m of a.syncMethods) {
        const flag = m.tscBlind ? ' [tsc盲区]' : '';
        const dang = m.dangerousLines.length ? ` 危险行 ${m.dangerousLines.join(',')}` : '';
        console.log(`      · ${m.method}(${m.returns})  调用 ${m.calls}（await ${m.awaited}）${flag}${dang}`);
      }
    }
  }

  if (testHits.length > 0) {
    console.log('\n== 测试断言盲区明细 ==');
    for (const h of testHits) console.log(`  ${h.file}:${h.line}  ${h.code}`);
  }

  console.log(`\n工作单已写：${OUT.replace(SERVER + '/', '')}`);

  if (gate && (syncTotal > 0 || testHits.length > 0)) {
    if (syncTotal > 0) {
      console.log(`\n✗ 门禁失败：仍有 ${syncTotal} 个同步 repo 方法（${dirty.length} 个 api）。PG 无法同步返回，必须 async 化。`);
    }
    if (testHits.length > 0) {
      console.log(`\n✗ 门禁失败：${testHits.length} 处断言直接对 Promise 求值（tsc 抓不到，必须补 await）。`);
    }
    return 1;
  }
  if (gate) {
    console.log('\n✓ 门禁通过：43 条 repo 接口已全部异步化。');
  }
  return 0;
}

process.exit(main());
