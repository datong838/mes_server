#!/usr/bin/env tsx
/**
 * gen-rest-alias.ts —— 生成 REST 语义别名表（M4-1）。
 *
 * 输入：`tasknet/M4-端点对照表.json`（R1 AST 盘点产物）+ `cloud/contracts/schemas/INDEX.json`
 * 输出：`cloud/server/src/http/rest-alias.json`
 *
 * 规则（保守，宁缺勿错）：
 *   1. 端点路径按 `-`→camel、逐段 `.` 连接得到候选 apiId；
 *   2. 候选必须**恰好命中**契约 api（不做模糊），且契约 kind 推出的 method 与
 *      前端调用 method **一致**（不一致的进 methodMismatch，不生成 alias）；
 *   3. 每条 alias 必须带 evidence（哪条规则、原始端点、调用点），没有 evidence 不生成。
 *
 * 生成完仍需人复核：confidence=high 只代表"规则唯一命中"，不代表业务语义对。
 *
 * 用法：npx tsx scripts/gen-rest-alias.ts [--write]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..'); // mrpmes/
const ENDPOINTS = join(ROOT, 'tasknet/散文件归档-20261221/M3M4方案族/M4-端点对照表.json');
const CONTRACTS = join(ROOT, 'cloud/contracts/schemas/INDEX.json');
const OUT = join(HERE, '..', 'src', 'http', 'rest-alias.json');

interface Row { method: string; url: string; apiId: string; hasHandler: boolean; prefix?: 'tnet' | 'bare' }
interface Report { matched: Row[]; methodMismatch: Array<{ method: string; url: string; apiId: string; kind: string }> }
interface ContractApi { api_id: string; kind?: 'command' | 'query' }

/**
 * endpoint → 别名表键（域内相对路径）。
 *
 * 2026-11-29 M4-c：前端存在两种前缀，`/api/tnet/<path>` 与 `/api/<path>`（无 tnet）。
 * 此前只剥前者，裸前缀端点算出的键会带 `/api/` 前缀，永远匹配不上请求路径，
 * 导致 24+ 条本可打通的端点一直 404。这里统一剥掉两种前缀。
 */
function keyOf(url: string): string {
  const path = url.split('?')[0].replace(/^.*?\/api\/(tnet\/)?/, '');
  return path.replace(/\{[^}]*\}/g, '{}').replace(/\/+$/, '');
}

function main(): void {
  const write = process.argv.includes('--write');
  const report = JSON.parse(readFileSync(ENDPOINTS, 'utf-8')) as Report;
  const idx = JSON.parse(readFileSync(CONTRACTS, 'utf-8')) as { apis: ContractApi[] };
  const kindOf = new Map(idx.apis.map((a) => [a.api_id, a.kind ?? (a.api_id.endsWith('.get') ? 'query' : 'command')]));

  const aliases: Record<string, { apiId: string; confidence: string; evidence: string; hasHandler: boolean }> = {};
  const skipped: string[] = [];
  const conflicts: string[] = [];

  for (const r of report.matched) {
    const kind = kindOf.get(r.apiId);
    if (kind === undefined) { skipped.push(`${r.method} ${r.url} → ${r.apiId}（契约无此 api）`); continue; }
    // 别名只管"路径 → apiId"；方法对不对由请求期 `req.method !== route.method → 405` 统一判。
    // （2026-11-29 实测：同一路径被前端既当 GET 列表又当 POST 动作，若在生成期按方法过滤，
    //   会把正确方法的那条也一起丢掉。）
    const want = kind === 'query' ? 'GET' : 'POST';
    const methodNote = r.method !== want ? `；注意：盘点到调用方法 ${r.method}，契约应为 ${want}（该调用点会 405，属前端待修）` : '';
    const key = keyOf(r.url);
    const prev = aliases[key];
    if (prev !== undefined) {
      // 同一路径两种前缀（`/api/tnet/x` 与 `/api/x`）会算出同一个键：
      // 同一 apiId → 合并证据（不是冲突）；不同 apiId → 真冲突，必须显性报出来。
      if (prev.apiId === r.apiId) {
        prev.evidence += `；另见 ${r.method} ${r.url}（${r.prefix ?? 'tnet'} 前缀）`;
        continue;
      }
      conflicts.push(`${key}：${prev.apiId} vs ${r.apiId}（${r.method} ${r.url}）`);
      continue;
    }
    aliases[key] = {
      apiId: r.apiId,
      confidence: 'high',
      evidence: `AST 端点 ${r.method} ${r.url}（${r.prefix ?? 'tnet'} 前缀）；路径逐段同构 → ${r.apiId}；契约 kind=${kind}${methodNote}`,
      hasHandler: r.hasHandler,
    };
  }

  // ── 人工补充表（rest-alias.manual.json）────────────────────────────
  // 规则只能覆盖"路径逐段同构"的情形（`cost/calculateDraft` → `cost.calculateDraft`）。
  // 而 rest-map 里还有一批 kebab 资源式路径（`energy/usage-drafts`、`bank-account`），
  // 它们的 apiId 要靠**语义判断**（usage-drafts ↔ usage.createDraft），规则转不出来。
  //
  // 约束（宁缺勿错）：
  //   1. 每条必须带 evidence（哪个前端调用点、为什么是这条契约），否则拒收；
  //   2. 与规则生成结果冲突时**显性报错**，不静默覆盖；
  //   3. apiId 必须在契约里存在，否则跳过并记录。
  const MANIFEST = join(HERE, '..', 'src', 'http', 'handler-manifest.json');
  const hasHandlerIds = new Set<string>(
    existsSync(MANIFEST)
      ? (JSON.parse(readFileSync(MANIFEST, 'utf8')) as { entries?: Array<{ apiId: string; entry?: string }> })
          .entries?.filter((e) => e.entry).map((e) => e.apiId) ?? []
      : [],
  );
  const MANUAL = join(HERE, '..', 'src', 'http', 'rest-alias.manual.json');
  let manualCount = 0;
  if (existsSync(MANUAL)) {
    const manual = JSON.parse(readFileSync(MANUAL, 'utf8')) as {
      aliases?: Record<string, { apiId: string; evidence: string }>;
    };
    for (const [key, v] of Object.entries(manual.aliases ?? {})) {
      if (typeof v?.apiId !== 'string' || typeof v?.evidence !== 'string' || v.evidence.trim() === '') {
        conflicts.push(`manual ${key}：缺 apiId 或 evidence，拒绝`);
        continue;
      }
      const prev = aliases[key];
      if (prev !== undefined) {
        if (prev.apiId === v.apiId) continue;          // 规则与人工一致：保留规则证据
        conflicts.push(`manual ${key}：与规则冲突 ${prev.apiId} vs ${v.apiId}`);
        continue;
      }
      const kind = kindOf.get(v.apiId);
      if (kind === undefined) {
        skipped.push(`manual ${key} → ${v.apiId}（契约无此 api）`);
        continue;
      }
      aliases[key] = {
        apiId: v.apiId,
        confidence: 'manual',
        evidence: `人工映射（${kind === 'query' ? 'GET' : 'POST'} 语义）：${v.evidence}`,
        hasHandler: hasHandlerIds.has(v.apiId),
      };
      manualCount += 1;
    }
  }

  const payload = {
    note: 'M4-1 REST 语义别名（gen-rest-alias.ts 生成，勿手改）。命中后按契约路由分发；'
      + 'hasHandler=false 的会在调用时返回 501（后端尚无实现），属预期。'
      + 'confidence=manual 的条目来自 rest-alias.manual.json（规则覆盖不到、需语义判断的那批）。',
    generated_by: 'scripts/gen-rest-alias.ts',
    total: Object.keys(aliases).length,
    manual_total: manualCount,
    aliases,
  };

  console.log(`生成别名 ${payload.total} 条；跳过 ${skipped.length} 条；冲突 ${conflicts.length} 条`);
  for (const s of skipped) console.log(`  ⊘ ${s}`);
  for (const c of conflicts) console.log(`  ⚠ ${c}`);
  if (write) {
    writeFileSync(OUT, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
    console.log(`✓ 已写 ${relative(ROOT, OUT)}`);
  }
}

main();
