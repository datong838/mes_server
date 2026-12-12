#!/usr/bin/env node
/**
 * verify-page-parity.cjs —— 有请求页的「数字对账」自动核验（2026-12-09）
 *
 * 背景：12-05 交付的 44 个接口，页面能打开、请求 200，但没人验过「页面上的数字是不是端点给的」。
 * 之前 13 页是手工对账的；剩下 37 页需要自动跑一遍，把「页面数字 ≠ 端点数字」的页挑出来。
 *
 * 做法：每个页面加载后
 *   1) 抓所有 /api/tnet 响应体，断言全部 2xx、有数据
 *   2) 从响应里取若干数值叶子（数量/金额/重量），按常见格式（原值、千分位、两位小数、百分比）在页面文本里找
 *   3) 命中 ≥1 个即判 PARITY-OK；一个都不命中判 CHECK（需人工看，可能是格式差异）
 *
 * 用法：node cloud/server/scripts/verify-page-parity.cjs [--limit=N]
 * 输出：tasknet/数据契约卡/数字对账-YYYYMMDD.csv
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const BASE = 'http://127.0.0.1:5173';
const CHROME = 'http://127.0.0.1:9223';
const OUT = path.join(ROOT, `tasknet/数据契约卡/数字对账-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.csv`);
const LIST = '/tmp/pages-to-verify.txt';

const argv = process.argv.slice(2);
const limitArg = (argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1];
const limit = limitArg ? Number(limitArg) : Infinity;

/** 收集 JSON 里的数值叶子（最多 40 个，去重） */
function numbersOf(obj, out = [], depth = 0) {
  if (out.length >= 40 || depth > 4 || obj == null) return out;
  if (typeof obj === 'number') { if (Number.isFinite(obj) && Math.abs(obj) >= 1) out.push(obj); return out; }
  if (Array.isArray(obj)) { for (const v of obj.slice(0, 6)) numbersOf(v, out, depth + 1); return out; }
  if (typeof obj === 'object') { for (const v of Object.values(obj)) numbersOf(v, out, depth + 1); return out; }
  return out;
}

const variants = (n) => {
  const set = new Set();
  set.add(String(n));
  set.add(n.toLocaleString('zh-CN'));
  set.add(n.toFixed(2));
  set.add(Number(n.toFixed(2)).toLocaleString('zh-CN'));
  set.add(Math.round(n).toLocaleString('zh-CN'));
  set.add(`${Math.round(n)}`);
  return [...set].filter((s) => s && s !== '0');
};

async function checkPage(page) {
  const t = await (await fetch(`${CHROME}/json/new?${encodeURIComponent(`${BASE}/#${page}`)}`, { method: 'PUT' })).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0; const pend = new Map();
  const reqs = []; // {id, url, status}
  const bodies = [];
  ws.onmessage = async (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); return; }
    if (m.method === 'Network.responseReceived' && /\/api\/tnet\//.test(m.params.response.url)) {
      reqs.push({ id: m.params.requestId, url: m.params.response.url, status: m.params.response.status });
    }
  };
  const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pend.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  await send('Network.enable'); await send('Runtime.enable');
  try {
    await new Promise((r) => setTimeout(r, 5500));
    for (const q of reqs.slice(0, 4)) {
      try {
        const b = await send('Network.getResponseBody', { requestId: q.id });
        const raw = b?.result?.body;
        if (raw) bodies.push(JSON.parse(raw));
      } catch { /* 响应体可能已释放 */ }
    }
    const ev = await send('Runtime.evaluate', { expression: 'document.body.innerText', returnByValue: true });
    const text = String(ev?.result?.result?.value || '').replace(/\s+/g, ' ');
    return { reqs, bodies, text };
  } finally {
    ws.close();
    await fetch(`${CHROME}/json/close/${t.id}`).catch(() => {});
  }
}

(async () => {
  const pages = fs.readFileSync(LIST, 'utf8').trim().split('\n').filter(Boolean).slice(0, limit);
  const out = [];
  for (const page of pages) {
    const rec = { page, calls: 0, bad: 0, nums: 0, hit: 0, verdict: '', sample: '' };
    try {
      const { reqs, bodies, text } = await checkPage(page);
      rec.calls = reqs.length;
      rec.bad = reqs.filter((r) => r.status < 200 || r.status >= 300).length;
      const nums = [...new Set(bodies.flatMap((b) => numbersOf(b)))].slice(0, 12);
      rec.nums = nums.length;
      const hits = [];
      for (const n of nums) {
        const v = variants(n).find((s) => text.includes(s));
        if (v) hits.push(`${n}→${v}`);
      }
      rec.hit = hits.length;
      rec.sample = hits.slice(0, 3).join(' | ');
      if (rec.bad) rec.verdict = 'HTTP-BAD';
      else if (!rec.calls) rec.verdict = 'NO-CALL';
      else if (!rec.nums) rec.verdict = 'NO-NUM';
      else if (rec.hit === 0) rec.verdict = 'CHECK';
      else rec.verdict = 'PARITY-OK';
    } catch (e) {
      rec.verdict = 'ERROR:' + ((e && e.message) || 'x').slice(0, 40);
    }
    out.push(rec);
    process.stderr.write(`${rec.verdict.padEnd(10)} ${page.padEnd(32)} calls=${rec.calls} bad=${rec.bad} nums=${rec.nums} hit=${rec.hit}\n`);
  }

  const head = ['页面', '请求数', '失败请求', '可核对数值', '命中数', '判定', '样例(端点值→页面值)'];
  const csv = [head, ...out.map((r) => [r.page, r.calls, r.bad, r.nums, r.hit, r.verdict, r.sample])]
    .map((l) => l.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))
    .join('\n');
  fs.writeFileSync(OUT, csv + '\n');

  const tally = out.reduce((a, r) => ((a[r.verdict] = (a[r.verdict] || 0) + 1), a), {});
  console.log('\n判定分布', JSON.stringify(tally));
  const bad = out.filter((r) => r.verdict !== 'PARITY-OK');
  if (bad.length) console.log(bad.map((r) => `${r.verdict} ${r.page} calls=${r.calls} nums=${r.nums}`).join('\n'));
  console.log('CSV:', OUT);
})();
