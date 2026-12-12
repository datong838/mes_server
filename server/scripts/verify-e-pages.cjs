#!/usr/bin/env node
/**
 * E 类页面验收（41 页）：页面内已有 /api 取数的页面，逐个实测是否真的取到数据。
 *
 * 口径：
 *  - 每页新开独立标签（避免会话污染，见台账 P-19）
 *  - 采集：业务请求（/api/tnet/*）状态、控制台异常、渲染文本长度、表格行数、禁词命中
 *  - 输出 CSV：mrpmes/tasknet/数据契约卡/E类验收-YYYYMMDD.csv
 *
 * 用法：node cloud/server/scripts/verify-e-pages.cjs [--chromePort 9223] [--base http://127.0.0.1:5173]
 */
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 ? argv[i + 1] : dflt;
};
const CHROME = `http://127.0.0.1:${opt('chromePort', '9223')}`;
const BASE = opt('base', 'http://127.0.0.1:5173');
const ROOT = path.resolve(__dirname, '../../..');
const LEDGER = path.join(ROOT, 'tasknet/数据契约卡/总账-368页服务状态.csv');
const OUT = path.join(
  ROOT,
  `tasknet/数据契约卡/E类验收-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.csv`,
);

const BANNED = ['临时', '测试', '演示', '示例', 'mock', 'Mock', 'MOCK'];

function readEList() {
  const lines = fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean);
  const out = [];
  for (const line of lines.slice(1)) {
    const cols = line.split('","').map((c) => c.replace(/^"|"$/g, ''));
    if (cols[2] && cols[2].startsWith('E ')) out.push({ page: cols[0], endpoint: cols[3] });
  }
  return out;
}

async function newTarget(url) {
  const res = await fetch(`${CHROME}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`new target failed ${res.status}`);
  return res.json();
}

async function closeTarget(id) {
  await fetch(`${CHROME}/json/close/${id}`).catch(() => {});
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => resolve(ws);
    ws.onerror = reject;
  });
}

async function inspect(page) {
  const target = await newTarget(`${BASE}/#${page.page}`);
  const ws = await connect(target.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  const requests = [];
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
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      const text = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
      if (text) exceptions.push('console.error: ' + text.slice(0, 200));
    }
    if (msg.method === 'Network.responseReceived') {
      const r = msg.params.response;
      if (r.url.includes('/api/')) {
        requests.push({ url: r.url.replace(BASE, ''), status: r.status, type: msg.params.type });
      }
    }
    if (msg.method === 'Network.loadingFailed') {
      const id = msg.params.requestId;
      requests.push({ url: 'FAILED:' + id, status: 0, type: msg.params.type, err: msg.params.errorText });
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
  await new Promise((r) => setTimeout(r, 5200));

  const probe = await send('Runtime.evaluate', {
    expression: `(() => {
      const txt = document.body.innerText || '';
      const rows = document.querySelectorAll('tbody tr').length;
      const notFound = !!document.querySelector('[data-testid="not-found"]');
      const shell = document.querySelector('[data-testid="router-shell"]');
      const cards = document.querySelectorAll('[data-card], .card, [class*="card"]').length;
      return { len: txt.length, rows, notFound, path: shell && shell.getAttribute('data-path'), cards, sample: txt.slice(0, 300) };
    })()`,
    returnByValue: true,
  });
  const body = await send('Runtime.evaluate', {
    expression: 'document.body.innerText || ""',
    returnByValue: true,
  });
  const text = (body.result && body.result.result && body.result.result.value) || '';
  const banned = BANNED.filter((w) => text.includes(w));

  ws.close();
  await closeTarget(target.id);

  const info = (probe.result && probe.result.result && probe.result.result.value) || {};
  const biz = requests.filter((r) => r.url.includes('/api/tnet/'));
  const biz200 = biz.filter((r) => r.status >= 200 && r.status < 300);
  const failed = requests.filter((r) => r.status === 0 || r.status >= 400);

  return {
    page: page.page,
    declared: page.endpoint,
    path: info.path || '',
    bizCalls: biz.length,
    biz200: biz200.length,
    bizList: biz.map((r) => `${r.status} ${r.url}`).join(' | '),
    failedList: failed.map((r) => `${r.status} ${r.url}`).join(' | '),
    exceptions: exceptions.join(' || ').slice(0, 400),
    bodyLen: info.len || 0,
    rows: info.rows || 0,
    notFound: info.notFound ? 'Y' : '',
    banned: banned.join('/'),
  };
}

(async () => {
  const list = readEList();
  console.log('E 类页面:', list.length);
  const results = [];
  for (const [i, page] of list.entries()) {
    try {
      const r = await inspect(page);
      results.push(r);
      const flag =
        r.notFound || r.exceptions || r.failedList || (r.bizCalls === 0 && r.rows === 0) ? '⚠' : '✓';
      console.log(
        `${flag} [${i + 1}/${list.length}] ${r.page}  biz=${r.bizCalls}/${r.biz200} rows=${r.rows} len=${r.bodyLen}${r.banned ? ' BANNED=' + r.banned : ''}`,
      );
      if (r.exceptions) console.log('    ex:', r.exceptions.slice(0, 200));
      if (r.failedList) console.log('    fail:', r.failedList.slice(0, 200));
    } catch (e) {
      results.push({ page: page.page, declared: page.endpoint, exceptions: 'PROBE_ERROR: ' + e.message });
      console.log(`✗ [${i + 1}/${list.length}] ${page.page} 探针失败: ${e.message}`);
    }
  }
  const head = [
    '页面',
    '总账命中端点',
    '实际 path',
    '业务请求数',
    '业务200数',
    '请求明细',
    '失败请求',
    '异常',
    '文本长度',
    '表格行数',
    '404页',
    '禁词',
  ];
  const csv = [head.join(',')].concat(
    results.map((r) =>
      [
        r.page,
        r.declared || '',
        r.path || '',
        r.bizCalls ?? '',
        r.biz200 ?? '',
        (r.bizList || '').replace(/,/g, ';'),
        (r.failedList || '').replace(/,/g, ';'),
        (r.exceptions || '').replace(/,/g, ';').replace(/\n/g, ' '),
        r.bodyLen ?? '',
        r.rows ?? '',
        r.notFound || '',
        r.banned || '',
      ]
        .map((v) => `"${String(v).replace(/"/g, "'")}"`)
        .join(','),
    ),
  );
  fs.writeFileSync(OUT, csv.join('\n') + '\n');
  const ok = results.filter((r) => !r.notFound && !r.exceptions && !r.failedList).length;
  const noData = results.filter((r) => (r.bizCalls || 0) === 0 && (r.rows || 0) === 0).length;
  console.log(`\n完成：${ok}/${results.length} 无异常；零请求且零行的页面 ${noData} 个`);
  console.log('CSV:', OUT);
})();
