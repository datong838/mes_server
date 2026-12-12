#!/usr/bin/env node
/**
 * verify-extra-routes.cjs —— 补测「不在 页面端点映射.csv 里」的路由（2026-12-09）
 *
 * 为什么需要：verify-pages.cjs 的页面清单来自 页面端点映射.csv（419 条），
 * 但路由全集是 549 条 —— 有 130 条（/stock/*、/documents/*、/equipment/*、/finance/*…）从未被测过。
 *
 * 用法：
 *   node verify-extra-routes.cjs --limit=20
 *   node verify-extra-routes.cjs --all
 * 输出：tasknet/数据契约卡/补测-额外路由-YYYYMMDD.csv
 */
const LEDGER_DAY = process.env.LEDGER_DAY || (() => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`; })();
const fs = require('fs');
const path = require('path');

const ROOT = '/Users/ddt/work/projects/aiagent/mrpmes';
const SRC = path.join(ROOT, 'client/renderer/src');
const CDP = 'http://127.0.0.1:9223';
const BASE = 'http://localhost:5173';

const argv = process.argv.slice(2);
const limit = Number((argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1] || (argv.includes('--all') ? Infinity : 20));

const rx = (f) => new Set([...fs.readFileSync(f, 'utf8').matchAll(/path:\s*'([^']+)'/g)].map((m) => m[1]));
const all = new Set([
  ...rx(path.join(SRC, 'routes/domains.tsx')),
  ...rx(path.join(SRC, 'routes/generated.tsx')),
  ...rx(path.join(SRC, 'routes/generatedClient.tsx')),
  ...rx(path.join(SRC, 'router.tsx')),
]);
const mapped = new Set(fs.readFileSync(path.join(ROOT, 'tasknet/数据契约卡/页面端点映射.csv'), 'utf8')
  .trim().split('\n').slice(1).map((l) => (l.match(/^"([^"]*)"/) || [])[1]).filter(Boolean));
const targets = [...all].filter((p) => p && p !== '/' && !mapped.has(p)).sort().slice(0, limit);

async function probe(route) {
  const url = `${BASE}/#${route}`;
  const res = await fetch(`${CDP}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0; const pending = new Map(); const apiCalls = []; const failures = []; const errors = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); return; }
    if (m.method === 'Network.requestWillBeSent' && /\/api\//.test(m.params.request.url)) apiCalls.push(m.params.request.url);
    if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) failures.push(`${m.params.response.status} ${m.params.response.url}`);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text);
  });
  const send = (method, params = {}) => new Promise((r) => { const mid = ++id; pending.set(mid, r); ws.send(JSON.stringify({ id: mid, method, params })); });
  await new Promise((r) => ws.addEventListener('open', r));
  await send('Network.enable'); await send('Page.enable'); await send('Runtime.enable');
  await send('Page.navigate', { url });
  await new Promise((r) => setTimeout(r, 3000));
  const r = await send('Runtime.evaluate', { expression: '({t:document.body.innerText,r:document.querySelectorAll("tbody tr").length})', returnByValue: true });
  const v = (r && r.result && r.result.value) || { t: '', r: 0 };
  await fetch(`${CDP}/json/close/${target.id}`).catch(() => {});
  return { route, calls: apiCalls.length, rows: v.r, len: (v.t || '').length, fails: failures.length, errors: errors.length, firstFail: failures[0] || '', firstErr: errors[0] || '' };
}

(async () => {
  const out = [];
  for (let i = 0; i < targets.length; i++) {
    const r = await probe(targets[i]);
    out.push(r);
    console.log(`${r.errors || r.fails ? '✗' : r.calls ? '✓' : '○'} ${r.route}  calls=${r.calls} rows=${r.rows} len=${r.len}${r.firstErr ? ' ERR=' + r.firstErr.slice(0, 40) : ''}${r.firstFail ? ' 4xx=' + r.firstFail.slice(0, 40) : ''}`);
  }
  const f = path.join(ROOT, `tasknet/数据契约卡/补测-额外路由-${LEDGER_DAY}.csv`);
  const head = '页面,业务请求数,表格行数,文本长度,失败请求,异常,首个失败,首个异常';
  const body = out.map((r) => [r.route, r.calls, r.rows, r.len, r.fails, r.errors, r.firstFail, r.firstErr].map((x) => `"${String(x).replace(/"/g, '""')}"`).join(','));
  fs.writeFileSync(f, [head, ...body].join('\n'), 'utf8');
  console.log(`\n共 ${out.length} 页，有请求 ${out.filter((r) => r.calls).length}，异常/失败 ${out.filter((r) => r.errors || r.fails).length}`);
  console.log('CSV:', f);
})();
