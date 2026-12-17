#!/usr/bin/env node
/**
 * 有请求页面的运行时验收（默认取 页面端点映射.csv 里 has=Y 的全部页面）
 *
 * 解决什么问题：静态只能证明代码里写了 URL。总账把 23 个"代码里有请求"的页面
 * 归成了 A/B/C/D，导致"已接线"被当成"待接线"。这份逐页真跑，看它到底有没有拿到数据。
 *
 * 用法：
 *   node cloud/server/scripts/verify-pages.cjs                 # has=Y 全部
 *   node cloud/server/scripts/verify-pages.cjs --all           # 全部（含无请求）
 *   node cloud/server/scripts/verify-pages.cjs --filter=spot   # 页面含关键字
 * 输出：tasknet/数据契约卡/验收-有请求页-YYYYMMDD.csv
 */
const LEDGER_DAY = process.env.LEDGER_DAY || (() => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`; })();
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const hit = argv.find((a) => a === '--' + n || a.startsWith('--' + n + '='));
  if (!hit) return d;
  return hit.includes('=') ? hit.split('=').slice(1).join('=') : true;
};
const CHROME = `http://127.0.0.1:${arg('chromePort', '9223')}`;
const BASE = arg('base', 'http://127.0.0.1:5173');
const ROOT = path.resolve(__dirname, '../../..');
const MAP = path.join(ROOT, 'tasknet/数据契约卡/页面端点映射.csv');
const OUT = path.join(
  ROOT,
  `tasknet/数据契约卡/验收-有请求页-${LEDGER_DAY}.csv`,
);

const BANNED = ['临时', '测试', '演示', '示例', 'mock', 'Mock'];
// 按路由豁免的合法业务术语（与 checks/page_probe.mjs BANNED_EXEMPT 同口径）：
//   「临时占用」ADM03 恢复域名词；「实际测试/测试映射」EQ03 验收术语；「临时设备」ADM02 业务字段
const BANNED_EXEMPT = {
  '/page/correction-recovery': ['临时'],
  '/page/equipment-qualification': ['测试'],
  '/page/terminal-governance': ['临时'],
};

function readList() {
  const all = arg('all', false);
  const filter = arg('filter', '');
  // --pages=<文件>：按行给页面名，只跑清单里的页（用于局部体检，不必全量 415 页）
  const pagesArg = arg('pages', '');
  const only = pagesArg
    ? new Set(fs.readFileSync(pagesArg, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean))
    : null;
  const lines = fs.readFileSync(MAP, 'utf8').trim().split('\n').slice(1);
  const rows = lines.map((l) => {
    const c = l.split('","').map((v) => v.replace(/^"|"$/g, ''));
    return { page: c[0], design: c[3], eps: c[4], has: c[5] };
  });
  return rows.filter(
    (r) => (only ? only.has(r.page) : all || r.has === 'Y') && (!filter || r.page.includes(filter)),
  );
}

async function newTarget(url) {
  const res = await fetch(`${CHROME}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`new target failed ${res.status}`);
  return res.json();
}

async function inspect(page) {
  const target = await newTarget(`${BASE}/#${page.page}`);
  const ws = await new Promise((resolve, reject) => {
    const w = new WebSocket(target.webSocketDebuggerUrl);
    w.onopen = () => resolve(w);
    w.onerror = reject;
  });
  let seq = 0;
  const pending = new Map();
  const res200 = [];
  const failed = [];
  const exceptions = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      exceptions.push((d.exception && (d.exception.description || d.exception.value)) || d.text);
    }
    if (msg.method === 'Network.responseReceived') {
      const u = msg.params.response.url;
      if (!u.includes('/api/')) return;
      const p = u.replace(BASE, '').replace('http://127.0.0.1:8080', '');
      if (msg.params.response.status >= 200 && msg.params.response.status < 300) res200.push(p);
      else failed.push(msg.params.response.status + ' ' + p);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send('Runtime.enable');
  await send('Network.enable');
  await new Promise((r) => setTimeout(r, 5000));
  const probe = await send('Runtime.evaluate', {
    expression: `(() => {
      const txt = document.body.innerText || '';
      return {
        len: txt.length,
        rows: document.querySelectorAll('tbody tr').length,
        notFound: !!document.querySelector('[data-testid="not-found"]'),
        hasEmptyHint: /暂无|来源缺失|没有数据/.test(txt),
      };
    })()`,
    returnByValue: true,
  });
  const body = await send('Runtime.evaluate', { expression: 'document.body.innerText || ""', returnByValue: true });
  const text = (body.result && body.result.result && body.result.result.value) || '';
  ws.close();
  await fetch(`${CHROME}/json/close/${target.id}`).catch(() => {});
  const info = (probe.result && probe.result.result && probe.result.result.value) || {};
  // 排除「全局身份引导」请求：顶栏每次加载会取 /api/auth/whoami 与 员工总数，
  // 那是全站公共件、不是本页业务数据；不排除会把「页面零请求」全部刷成有请求（假绿）。
  const biz = res200.filter((u) => !/\/api\/(chat|im)\//.test(u)
    && !/\/api\/auth\//.test(u)
    && !/\/api\/tnet\/page\/peopleJourney\?pageSize=1$/.test(u));
  return {
    page: page.page,
    design: page.design,
    declared: page.eps,
    bizCalls: biz.length,
    calls: biz.join(' | '),
    failed: failed.join(' | '),
    exceptions: exceptions.join(' || ').slice(0, 300),
    len: info.len || 0,
    rows: info.rows || 0,
    notFound: info.notFound ? 'Y' : '',
    emptyHint: info.hasEmptyHint ? 'Y' : '',
    banned: BANNED.filter((w) => !((BANNED_EXEMPT[page.page] || []).includes(w)) && text.includes(w)).join('/'),
  };
}

(async () => {
  const list = readList();
  console.log('待验页面:', list.length);
  const results = [];
  for (const [i, p] of list.entries()) {
    try {
      const r = await inspect(p);
      results.push(r);
      const flag = r.notFound || r.exceptions || r.failed ? '⚠' : r.bizCalls === 0 ? '○' : '✓';
      console.log(
        `${flag} [${i + 1}/${list.length}] ${r.page}  calls=${r.bizCalls} rows=${r.rows} len=${r.len}${r.banned ? ' BANNED=' + r.banned : ''}`,
      );
      if (r.failed) console.log('    fail:', r.failed.slice(0, 160));
      if (r.exceptions) console.log('    ex:', r.exceptions.slice(0, 160));
    } catch (e) {
      results.push({ page: p.page, exceptions: 'PROBE_ERROR: ' + e.message });
      console.log(`✗ ${p.page} 探针失败 ${e.message}`);
    }
  }
  const head = ['页面', '设计件', '声明端点', '业务请求数', '请求明细', '失败请求', '异常', '文本长度', '表格行数', '404页', '有空态提示', '禁词'];
  const csv = [head.join(',')].concat(
    results.map((r) =>
      [
        r.page, r.design || '', r.declared || '', r.bizCalls ?? '', r.calls || '', r.failed || '',
        (r.exceptions || '').replace(/\n/g, ' '), r.len ?? '', r.rows ?? '', r.notFound || '', r.emptyHint || '', r.banned || '',
      ]
        .map((v) => `"${String(v).replace(/"/g, "'").replace(/,/g, ';')}"`)
        .join(','),
    ),
  );
  fs.writeFileSync(OUT, csv.join('\n') + '\n');
  const zero = results.filter((r) => (r.bizCalls ?? 0) === 0).length;
  const bad = results.filter((r) => r.notFound || r.exceptions || r.failed).length;
  console.log(`\n完成 ${results.length} 页：零业务请求 ${zero}，异常/失败 ${bad}`);
  console.log('CSV:', OUT);
})();
