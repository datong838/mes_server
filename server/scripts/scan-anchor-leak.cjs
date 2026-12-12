#!/usr/bin/env node
/**
 * scan-anchor-leak.cjs —— 扫描页面界面文本里是否出现迁移锚点名（2026-12-10）
 *
 * 为什么：`LEGACY_DEFAULT_*` 是迁移占位行，不该出现在业务界面上。
 * 我在 /page/shop-floor 上撞见过（物料名、单位都显示成 LEGACY_DEFAULT_item / LEGACY_DEFAULT_uom），
 * 用户看到会认为系统坏了。本脚本用 CDP 逐页读 document.body.innerText，统计泄漏次数并给出样例。
 *
 * 用法：
 *   node cloud/server/scripts/scan-anchor-leak.cjs                # 扫映射表里 has=Y 的页
 *   node cloud/server/scripts/scan-anchor-leak.cjs --all          # 扫全部
 *   node cloud/server/scripts/scan-anchor-leak.cjs --filter=stock # 只扫含关键字的页
 *
 * 输出：tasknet/数据契约卡/锚点泄漏-YYYYMMDD.csv
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const MAP = path.join(ROOT, 'tasknet/数据契约卡/页面端点映射.csv');
const day = (() => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; })();
const OUT = path.join(ROOT, `tasknet/数据契约卡/锚点泄漏-${day}.csv`);
const BASE = process.env.BASE || 'http://localhost:5173';
const CHROME = `http://127.0.0.1:${process.env.CHROME_PORT || '9223'}`;

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const hit = argv.find((a) => a === '--' + n || a.startsWith('--' + n + '='));
  if (!hit) return d;
  return hit.includes('=') ? hit.split('=').slice(1).join('=') : '1';
};
const ALL = argv.includes('--all');
const FILTER = arg('filter', '');

function parseCsv(text) {
  const rows = []; let row = []; let cur = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (c !== '\r') cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const head = rows.shift() || [];
  return rows.filter((r) => r.length).map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}

const pages = parseCsv(fs.readFileSync(MAP, 'utf8'))
  .filter((r) => (ALL || r['代码里有请求'] === 'Y') && (!FILTER || r['页面'].includes(FILTER)))
  .map((r) => r['页面']);
const uniq = [...new Set(pages)];
console.log(`待扫 ${uniq.length} 页（${ALL ? '全部' : '有请求'}${FILTER ? `，关键字 ${FILTER}` : ''}）`);

async function newTarget(url) {
  const res = await fetch(`${CHROME}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`new target HTTP ${res.status}`);
  return res.json();
}

async function scanPage(page) {
  const t = await newTarget(`${BASE}/#${page}`);
  const ws = await new Promise((resolve, reject) => {
    const w = new WebSocket(t.webSocketDebuggerUrl);
    w.onopen = () => resolve(w);
    w.onerror = reject;
  });
  let seq = 0; const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  await send('Page.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Page.reload', { ignoreCache: true });
  await new Promise((r) => setTimeout(r, 6500));
  const r = await send('Runtime.evaluate', {
    expression: `(() => {
      const t = document.body ? document.body.innerText : '';
      const hits = t.match(/LEGACY_DEFAULT_[A-Za-z0-9_]*/g) || [];
      const uniq = [...new Set(hits)];
      return JSON.stringify({ count: hits.length, kinds: uniq.slice(0, 6), sample: t.slice(0, 0) });
    })()`,
    returnByValue: true,
  });
  ws.close();
  try {
    const v = JSON.parse(r.result.result.value);
    return { page, count: v.count, kinds: v.kinds.join(' | ') };
  } catch { return { page, count: -1, kinds: 'PARSE_ERROR' }; }
}

async function main() {
const results = [];
for (let i = 0; i < uniq.length; i++) {
  const p = uniq[i];
  try {
    const r = await scanPage(p);
    results.push(r);
    const mark = r.count > 0 ? '✗ 泄漏' : '✓';
    console.log(`${mark} [${i + 1}/${uniq.length}] ${p}  锚点 ${r.count}${r.count > 0 ? '  ← ' + r.kinds : ''}`);
  } catch (e) {
    results.push({ page: p, count: -1, kinds: String(e.message || e) });
    console.log(`! [${i + 1}/${uniq.length}] ${p}  ERROR ${e.message || e}`);
  }
}

const head = ['页面', '锚点出现次数', '锚点类型'];
const csv = [head.join(',')].concat(
  results.map((r) => [r.page, r.count, r.kinds].map((v) => `"${String(v).replace(/"/g, "'")}"`).join(',')),
);
fs.writeFileSync(OUT, csv.join('\n') + '\n');

const leak = results.filter((r) => r.count > 0);
console.log(`\n完成 ${results.length} 页：泄漏 ${leak.length} 页，干净 ${results.filter((r) => r.count === 0).length} 页`);
console.log(`CSV: ${OUT}`);
if (leak.length) {
  console.log('\n泄漏清单：');
  for (const r of leak.sort((a, b) => b.count - a.count)) console.log(`  ${String(r.count).padStart(4)}  ${r.page}  ← ${r.kinds}`);
}
}

main().catch((e) => { console.error(e); process.exit(1); });
