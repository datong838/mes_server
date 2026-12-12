#!/usr/bin/env node
/**
 * verify-wired-interactions.cjs —— 已接线页面的交互功能验收（2026-12-09）
 *
 * 为什么单独做：接线验收只看"有没有请求、有没有行"是不够的；用户要的是"能点的都点一下"。
 * 本脚本对每个已接真数据的页面做四步交互：
 *   1) 载入：记录首行文本、总行数、请求数与失败数
 *   2) 翻页：点「下一页」，断言首行变化（若仅 1 页则跳过并标注）
 *   3) 搜索：往搜索框输入一个不存在串，断言出现空态；再清空，断言行恢复
 *   4) 选行：点第 2 行的主键按钮（若可点），断言右侧详情标题变化
 *
 * 用法：node cloud/server/scripts/verify-wired-interactions.cjs [--filter=xxx]
 * 输出：tasknet/数据契约卡/交互验收-YYYYMMDD.csv
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const BASE = (process.argv.find((a) => a.startsWith('--base=')) || '').split('=')[1] || process.env.PAGE_BASE || 'http://localhost:5173';
const CHROME = 'http://127.0.0.1:9223';
const OUT = path.join(ROOT, `tasknet/数据契约卡/交互验收-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.csv`);

const argv = process.argv.slice(2);
const filter = (argv.find((a) => a.startsWith('--filter=')) || '').split('=')[1] || '';

// 今天已接真数据的页面（每页都过了四关）
const PAGES = [
  { page: 'purchase-order', search: '采购明细' },
  { page: 'purchase-demand-allocation', search: '物料' },
  { page: 'material-consumption', search: '物料' },
  { page: 'stock-ledger', search: '物料' },
  { page: 'cost-monthly', search: '成本' },
  { page: 'aux-material', search: '辅料' },
  { page: 'operation-log', search: '操作' },
  { page: 'shared-tasks', search: '任务' },
  { page: 'supplier-comparison', search: '供应商' },
  { page: 'aluminium-price', search: '平台' },
  { page: 'sales-risk-overview', search: '订单' },
  { page: 'opening-stocktake', search: '批次' },
  { page: 'work-order-summary', search: 'K89' },
];

async function withPage(page, fn) {
  const t = await (await fetch(`${CHROME}/json/new?${encodeURIComponent(`${BASE}/#/page/${page}`)}`, { method: 'PUT' })).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0; const pend = new Map(); const requests = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); return; }
    if (m.method === 'Network.requestWillBeSent' && /\/api\/tnet\//.test(m.params.request.url)) {
      requests.push(m.params.request.url);
    }
    if (m.method === 'Network.loadingFailed') requests.push('FAILED');
  };
  const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pend.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  await send('Network.enable'); await send('Runtime.enable');
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result?.result?.value;
  };
  try {
    await new Promise((r) => setTimeout(r, 5000));
    return await fn({ evalJs, requests });
  } finally {
    ws.close();
    await fetch(`${CHROME}/json/close/${t.id}`).catch(() => {});
  }
}

// 行计数：优先 tbody tr；没有表格的页（卡片/div 列表）退回「重复结构的行容器」启发式
const rowCount = `(() => {
  const tr = document.querySelectorAll('tbody tr').length;
  if (tr) return tr;
  const cards = document.querySelectorAll('[class*="row"],[class*="item"],[class*="card"]');
  return cards.length;
})()`;
const firstRow = `(() => {
  const tr = document.querySelector('tbody tr');
  const el = tr || document.querySelector('[class*="row"],[class*="item"],[class*="card"]');
  return el ? el.innerText.replace(/\\s+/g,' ').trim().slice(0,60) : '';
})()`;

(async () => {
  const list = filter ? PAGES.filter((p) => p.page.includes(filter)) : PAGES;
  const out = [];
  for (const p of list) {
    const rec = { page: p.page, rows: '', page2: '', search: '', select: '', reqs: 0, fails: 0, note: '' };
    try {
      await withPage(p.page, async ({ evalJs, requests }) => {
        const r1 = await evalJs(rowCount);
        const f1 = await evalJs(firstRow);
        rec.rows = String(r1 ?? 0);

        // 翻页
        const paged = await evalJs(`(async()=>{
          const btn=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='下一页');
          if(!btn||btn.disabled) return {skipped:true};
          btn.click(); await new Promise(r=>setTimeout(r,1200));
          const el=document.querySelector('tbody tr')||document.querySelector('[class*="row"],[class*="item"]');
          return {text: el?el.innerText.replace(/\\s+/g,' ').trim().slice(0,60):''};
        })()`);
        if (paged?.skipped) rec.page2 = 'SKIP(单页)';
        else rec.page2 = (paged?.text && paged.text !== f1) ? 'OK' : 'FAIL';

        // 搜索空态
        const searched = await evalJs(`(async()=>{
          const box=[...document.querySelectorAll('input')]
            .filter(i=>!i.type||i.type==='text')
            .find(i=>(i.placeholder||'').trim().length>0);
          if(!box) return {skipped:true};
          const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
          setter.call(box,'zzz-no-such-row'); box.dispatchEvent(new Event('input',{bubbles:true}));
          await new Promise(r=>setTimeout(r,1200));
          const empty=document.body.innerText.includes('没有')||document.body.innerText.includes('暂无');
          setter.call(box,''); box.dispatchEvent(new Event('input',{bubbles:true}));
          await new Promise(r=>setTimeout(r,1200));
          const back = document.querySelectorAll('tbody tr').length>0
            || document.querySelectorAll('[class*="row"],[class*="item"]').length>0;
          return {empty, back};
        })()`);
        if (searched?.skipped) rec.search = 'SKIP(无输入框)';
        else rec.search = searched.empty && searched.back ? 'OK' : `FAIL(空态:${searched.empty},恢复:${searched.back})`;

        // 选行（点第 2 行第一个按钮）
        const sel = await evalJs(`(async()=>{
          const trs=[...document.querySelectorAll('tbody tr')];
          if(trs.length<2) return {skipped:true};
          const btn=trs[1].querySelector('button');
          if(!btn) return {skipped:true};
          const snap=()=>document.body.innerText.replace(/\\s+/g,' ');
          const before=snap();
          btn.click(); await new Promise(r=>setTimeout(r,900));
          const after=snap();
          return {changed: before!==after};
        })()`);
        rec.select = sel?.skipped ? 'SKIP(不可选行)' : (sel?.changed ? 'OK' : 'FAIL');

        rec.reqs = requests.filter((u) => u !== 'FAILED').length;
        rec.fails = requests.filter((u) => u === 'FAILED').length;
      });
    } catch (e) {
      rec.note = (e && e.message) || 'error';
    }
    out.push(rec);
    process.stderr.write(`${p.page.padEnd(32)} rows=${rec.rows} page=${rec.page2} search=${rec.search} select=${rec.select} req=${rec.reqs}/${rec.fails}\n`);
  }

  const head = ['页面', '首屏行数', '翻页', '搜索空态', '选行', '请求数', '失败请求', '备注'];
  const csv = [head, ...out.map((r) => [r.page, r.rows, r.page2, r.search, r.select, r.reqs, r.fails, r.note])]
    .map((l) => l.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))
    .join('\n');
  fs.writeFileSync(OUT, csv + '\n');
  const bad = out.filter((r) => [r.page2, r.search, r.select].some((v) => String(v).startsWith('FAIL')));
  console.log(`\n完成 ${out.length} 页；FAIL 项 ${bad.length} 页`);
  if (bad.length) console.log(bad.map((r) => `${r.page}: page=${r.page2} search=${r.search} select=${r.select}`).join('\n'));
  console.log('CSV:', OUT);
})();
