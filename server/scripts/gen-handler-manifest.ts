#!/usr/bin/env tsx
/**
 * gen-handler-manifest.ts —— 为 139 个 handler 识别主入口导出（M2 步 3，2026-11-29）。
 *
 * 为什么需要：实测 139 个 handler 的导出命名**不统一**（81 个有 `xxxHandler`，
 * 34 个叫 `grantLimited`/`handleCreateDraftCommand`/`moldRetire`… 什么都有），
 * 无法靠单一正则机械绑定。本脚本按优先级评分，产出 manifest（含置信度），
 * 低置信项标 needsReview 供人工确认——**不猜**。
 *
 * 评分优先级：
 *   1. handleXxx（130 分）——最标准
 *   2. xxxHandler（120）
 *   3. createXxxHandler（110）
 *   4. 与 api_id 尾段 camelCase 同名（100，如 createDraft）
 *   5. createXxx（80）
 *   6. 其它导出（50，低置信）
 * 排除：大写常量、*ErrorCode、*Error 类、Schema、RE 结尾、纯类型导出。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface Candidate {
  name: string;
  score: number;
}
interface ManifestEntry {
  apiId: string;
  file: string;
  entry: string | null;
  /** 入口形态（静态判定，避免运行时预调用产生副作用）：
   *  direct=直接执行(input)；factory=工厂(deps)→返回 handler；instance=类实例有 .handle */
  kind: 'direct' | 'factory' | 'instance';
  confidence: 'high' | 'medium' | 'needsReview';
  candidates: Candidate[];
  resultShape: 'result-union' | 'ok-result' | 'unknown';
}

/** 静态判定入口形态：看该导出定义的第一个参数名 + 是否 new 实例。 */
function kindOf(src: string, name: string): ManifestEntry['kind'] {
  // 类实例：export const xxx = new Xxx()
  if (new RegExp(`export const ${name} = new `).test(src)) return 'instance';
  // 函数参数名：function NAME( 或 const NAME = ( 之后
  const patterns = [
    new RegExp(`function ${name}\\s*<[^>]*>?\\s*\\(\\s*([A-Za-z_][A-Za-z0-9_]*)`),
    new RegExp(`function ${name}\\s*\\(\\s*([A-Za-z_][A-Za-z0-9_]*)`),
    new RegExp(`const ${name}[^=]*=\\s*\\(\\s*([A-Za-z_][A-Za-z0-9_]*)`),
  ];
  for (const re of patterns) {
    const m = src.match(re);
    if (m) {
      const arg = m[1].toLowerCase();
      if (/^(deps|dependencies|options|config|opts)$/.test(arg)) return 'factory';
      return 'direct';
    }
  }
  // 无参数函数（工厂常见）也按 factory 处理
  if (new RegExp(`function ${name}\\s*\\(\\s*\\)`).test(src)) return 'factory';
  return 'direct';
}

function walk(dir: string, acc: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === 'node_modules' || n.startsWith('.')) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, acc);
    else if (n.endsWith('.handler.ts')) acc.push(p);
  }
  return acc;
}

const EXPORT_RE = /^export (?:async )?(?:function|const) ([A-Za-z0-9_]+)/gm;

function candidatesOf(file: string, apiId: string): Candidate[] {
  const src = readFileSync(file, 'utf8');
  const action = apiId.split('.').pop() ?? '';
  const actionCamel = action.charAt(0).toLowerCase() + action.slice(1);
  const all: string[] = [];
  for (const m of src.matchAll(EXPORT_RE)) all.push(m[1]);

  const out: Candidate[] = [];
  for (const name of all) {
    // 排除常量/类型/错误类
    if (/^[A-Z0-9_]+$/.test(name)) continue;
    if (/(Error|ErrorCode|Schema|_RE|RE)$/.test(name)) continue;
    if (/^SCHEMA|^COMMAND|^MAINTENANCE/.test(name)) continue;
    // 排除 repo/deps/辅助函数（2026-11-29 自审：mold.retire 曾误选 createInMemoryMoldRepository）
    if (/^create(InMemory|Default|Dependency)/.test(name)) continue;
    if (/^(parse|validate|format|is|assert|hash|compute|reset|get[A-Z]|set[A-Z]|clear|fingerprint|digest|bump|stable)/.test(name)) continue;
    let score = 0;
    // 2026-11-29 实测修正：原规则让 `createXxxHandler`(工厂) 压过 `createDraft`(执行入口)，
    // 导致 registry 调用工厂拿到函数而非结果（delivery.notice 实测 400）。
    // 正确优先级：执行入口 > 同名 > 工厂。
    if (/^handle[A-Z]/.test(name)) score = 130;          // handleCreateDraft：执行入口
    else if (name === actionCamel) score = 125;          // createDraft：与 api 动作同名
    else if (/^create[A-Z].*Handler$/.test(name)) score = 60;  // createXxxHandler：**工厂**，降权
    else if (/Handler$/.test(name)) score = 100;         // xxxHandler：可能是执行或实例
    else if (/^create[A-Z]/.test(name)) score = 90;      // createXxx：可能执行
    else if (/^[a-z][A-Za-z0-9]*$/.test(name)) score = 50;
    if (score > 0) out.push({ name, score });
  }
  return out.sort((a, b) => b.score - a.score);
}

function shapeOf(file: string): ManifestEntry['resultShape'] {
  const src = readFileSync(file, 'utf8');
  if (/Result<[^>]*,\s*[A-Za-z]/.test(src) || /ok:\s*false;\s*readonly error/.test(src)) {
    return /ok:\s*true;\s*readonly value/.test(src) ? 'result-union' : 'ok-result';
  }
  if (/ok:\s*true;\s*readonly (result|value)/.test(src)) return 'ok-result';
  if (/readonly ok:\s*boolean/.test(src)) return 'result-union';
  return 'unknown';
}

function main(): void {
  const args = process.argv.slice(2);
  const opt = (k: string, d: string): string => {
    const i = args.indexOf(k);
    return i >= 0 && args[i + 1] ? args[i + 1] : d;
  };
  const srcDir = opt('--src', '../src'.replace('../src', './src'));
  const out = opt('--out', './src/http/handler-manifest.json');

  const entries: ManifestEntry[] = [];
  for (const file of walk(srcDir).sort()) {
    const apiId = file.split('/').pop()!.replace('.handler.ts', '');
    const cands = candidatesOf(file, apiId);
    let entry: string | null = null;
    let confidence: ManifestEntry['confidence'] = 'needsReview';
    if (cands.length > 0) {
      entry = cands[0].name;
      const top = cands[0].score;
      const second = cands[1]?.score ?? 0;
      if (top >= 100) confidence = 'high';
      else if (top >= 80 || (top >= 50 && second < top)) confidence = 'medium';
      else confidence = 'needsReview';
    }
    const src = readFileSync(file, 'utf8');
    entries.push({
      apiId, file: file.replace(/^\.\//, ''), entry,
      kind: entry ? kindOf(src, entry) : 'direct',
      confidence, candidates: cands.slice(0, 4), resultShape: shapeOf(file),
    });
  }

  const byConf = {
    high: entries.filter((e) => e.confidence === 'high').length,
    medium: entries.filter((e) => e.confidence === 'medium').length,
    needsReview: entries.filter((e) => e.confidence === 'needsReview').length,
  };
  writeFileSync(out, JSON.stringify({ generated_by: 'scripts/gen-handler-manifest.ts', total: entries.length, by_confidence: byConf, entries }, null, 2) + '\n', 'utf8');
  console.log(`✓ handler-manifest.json：${entries.length} 个  high=${byConf.high} medium=${byConf.medium} needsReview=${byConf.needsReview}`);
  for (const e of entries.filter((x) => x.confidence === 'needsReview')) {
    console.log(`  ? ${e.apiId} → ${e.entry ?? '(none)'}  候选: ${e.candidates.map((c) => `${c.name}(${c.score})`).join(', ') || '空'}`);
  }
}

main();
