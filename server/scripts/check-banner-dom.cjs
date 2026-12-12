#!/usr/bin/env node
/** check-banner-dom.cjs —— 验证提示条是否真的渲染到 DOM 文本里（2026-12-09）
 * 用法: node check-banner-dom.cjs /page/a /page/b ...
 * 判据: document.body.innerText 含「版式样张」→ OK；否则 MISS（说明改的不是被挂载的组件）
 */
const CDP = 'http://127.0.0.1:9223';
const BASE = 'http://localhost:5173';

async function probe(url) {
  const res = await fetch(`${CDP}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const send = (method, params = {}) => new Promise((resolve) => {
    const mid = ++id;
    const onMsg = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === mid) { ws.removeEventListener('message', onMsg); resolve(m.result); }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  await new Promise((r) => ws.addEventListener('open', r));
  await send('Page.enable');
  await send('Page.navigate', { url });
  await new Promise((r) => setTimeout(r, 2500));
  const r = await send('Runtime.evaluate', {
    expression: 'document.body.innerText', returnByValue: true,
  });
  const text = (r && r.result && r.result.value) || '';
  await fetch(`${CDP}/json/close/${target.id}`).catch(() => {});
  return text;
}

(async () => {
  const pages = process.argv.slice(2);
  let ok = 0, miss = 0;
  for (const p of pages) {
    const text = await probe(`${BASE}/#${p}`);
    const hit = text.includes('版式样张');
    console.log(`${hit ? 'OK  ' : 'MISS'} ${p}  len=${text.length}`);
    hit ? ok++ : miss++;
  }
  console.log(`\n合计 ${pages.length}：渲染生效 ${ok}，未生效 ${miss}`);
})();
