#!/usr/bin/env node
/**
 * check-number-provenance.cjs —— 页面数字溯源检查（2026-12-09）
 *
 * 目的：页面上的数字，能不能在它自己发出的 /api 响应里找到？
 *   找得到 → 至少不是凭空写的；找不到 → 可能是硬编码/自造（需人工看）。
 *
 * 做法：CDP 打开页面，抓所有 /api 响应体，取 innerText 里的数字（≥3 位），做集合比对。
 * 注意：汇总值（如合计、百分比）不一定在响应里出现 → 本脚本只给"溯源率"，不直接判缺陷。
 *
 * 用法：
 *   node check-number-provenance.cjs --limit=12
 *   node check-number-provenance.cjs --all
 */
const LEDGER_DAY = process.env.LEDGER_DAY || (() => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`; })();
const fs = require('fs');
const path = require('path');

const ROOT = '/Users/ddt/work/projects/aiagent/mrpmes';
const CDP = 'http://127.0.0.1:9223';
const BASE = 'http://localhost:5173';

const argv = process.argv.slice(2);
const limit = Number((argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1] || (argv.includes('--all') ? Infinity : 12));
const src = (argv.find((a) => a.startsWith('--src=')) || '').split('=')[1] || `补测-额外路由-${LEDGER_DAY}.csv`;

const parseLine = (line) => {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (ch === ',' && !q) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur); return out.map((v) => v.trim());
};
const rows = fs.readFileSync(path.join(ROOT, 'tasknet/数据契约卡', src), 'utf8').trim().split('\n');
const head = parseLine(rows[0]);
const list = rows.slice(1).filter(Boolean).map((l) => {
  const c = parseLine(l); const r = {};
  head.forEach((h, i) => (r[h] = c[i] ?? ''));
  return r;
});
const targets = list.map((r) => r['页面']).filter(Boolean).slice(0, limit);

const NUMS = (s) => new Set((String(s).match(/\d[\d,]{2,}/g) || []).map((x) => x.replace(/,/g, '')).filter((x) => x.length >= 3));

async function probe(route) {
  const url = `${BASE}/#${route}`;
  const res = await fetch(`${CDP}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0; const pending = new Map(); const reqs = new Map(); const bodies = [];
  ws.addEventListener('message', async (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); return; }
    if (m.method === 'Network.requestWillBeSent') reqs.set(m.params.requestId, m.params.request.url);
    if (m.method === 'Network.loadingFinished') {
      const u = reqs.get(m.params.requestId) || '';
      if (/\/api\//.test(u)) {
        try {
          const r = await send('Network.getResponseBody', { requestId: m.params.requestId });
          if (r && r.body) bodies.push(r.body);
        } catch { /* ignore */ }
      }
    }
  });
  function send(method, params = {}) {
    return new Promise((r) => {
      const mid = ++id; pending.set(mid, r);
      ws.send(JSON.stringify({ id: mid, method, params }));
      setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); r(null); } }, 8000);
    });
  }
  await new Promise((r) => ws.addEventListener('open', r));
  await send('Network.enable'); await send('Page.enable'); await send('Runtime.enable');
  await send('Page.navigate', { url });
  await new Promise((r) => setTimeout(r, 3500));
  const r = await send('Runtime.evaluate', { expression: 'document.body.innerText', returnByValue: true });
  const text = (r && r.result && r.result.value) || '';
  await fetch(`${CDP}/json/close/${target.id}`).catch(() => {});
  const domNums = NUMS(text);
  const apiNums = new Set();
  for (const b of bodies) for (const n of NUMS(b)) apiNums.add(n);
  let hit = 0;
  for (const n of domNums) if (apiNums.has(n)) hit++;
  return { route, dom: domNums.size, hit, rate: domNums.size ? (hit / domNums.size) : null, bodies: bodies.length, sample: [...domNums].slice(0, 3).join(' ') };
}

(async () => {
  const out = [];
  for (const t of targets) {
    const r = await probe(t);
    out.push(r);
    const pct = r.rate === null ? 'n/a' : (r.rate * 100).toFixed(0) + '%';
    console.log(`${r.rate !== null && r.rate < 0.3 ? '?' : '·'} ${r.route}  dom=${r.dom} hit=${r.hit} 溯源=${pct} 响应=${r.bodies}  [${r.sample}]`);
  }
  const f = path.join(ROOT, `tasknet/数据契约卡/数字溯源-${LEDGER_DAY}.csv`);
  fs.writeFileSync(f, ['页面,页面数字数,可溯源数,溯源率,API响应数,样本'].join(',') + '\n'
    + out.map((r) => [r.route, r.dom, r.hit, r.rate === null ? '' : r.rate.toFixed(2), r.bodies, `"${r.sample}"`].join(',')).join('\n'), 'utf8');
  console.log('\nCSV:', f);
})();
