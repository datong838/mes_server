/* 页面 × 服务 总账（2026-12-08）
 *
 * 目的：把三份既有账对成一张，避免逐页重复探源（用户 2026-12-08 指出在返工）。
 *   ① 12-05《后端契约缺口清单》—— 哪些字段无源（51 列）、哪些列是占位（28 列）
 *   ② 12-05《接口缺口分批与验收》—— P1/P2/P3/P4 批次与卡点（C 层 32 页）
 *   ③ 12-06 视觉稿移植 —— 368 个 /page/* 视觉页换了入口
 *
 * 输出：tasknet/数据契约卡/总账-368页服务状态.csv + 控制台汇总
 *
 * 判定（按优先级）：
 *   W  今日已接线（前端读真数据、四关通过）
 *   A  端点已存在且返回数据 → 只差前端接线
 *   B  端点已存在但返回空/报错 → 需先查数据源（可能属 12-05 的"卡业务/诚实留空"）
 *   C  端点不存在，但 12-05 文档已登记为缺口（含 P4 等业务）→ 不重复设计，按批次推
 *   D  端点不存在，文档也未登记 → 真正的新缺口
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const REST = 'http://127.0.0.1:8080/api/tnet/';
const WIRED = new Set([
  '/page/purchase-order',
  '/page/material-consumption',
  '/page/stock-ledger',
  '/page/cost-monthly',
  '/page/aux-material',
  '/page/operation-log',
  '/page/shared-tasks',
]);

const be = fs.readFileSync('/tmp/routes-backend.txt', 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
const getSet = new Set(be.filter((l) => l.startsWith('GET ')).map((l) => l.slice(4).trim().toLowerCase()));

const docText = [
  'tasknet/后端契约缺口清单-20261205.md',
  'tasknet/接口缺口分批与验收-20261205.md',
].map((p) => fs.readFileSync(path.join(ROOT, p), 'utf8')).join('\n');

const rows = fs.readFileSync('tasknet/数据契约卡/三分类-页面性质.csv', 'utf8')
  .split(/\r?\n/).slice(1).filter(Boolean).map((l) => l.split(',').map((s) => s.trim()));
// 已有取数标记（第 5 列：有/无）——有 fetch 的页不属 A 类，它们本来就是 E（已接线，待验收）
const hasFetch = new Map(rows.map((r) => [r[0], (r[4] || '') === '有']));

const camel = (s) => s.split('-').map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w)).join('');

async function probe(ep) {
  try {
    const r = await fetch(REST + ep + '?page=1&pageSize=2', {signal: AbortSignal.timeout(10000)});
    if (!r.ok) return {ok: false, status: r.status};
    const j = await r.json();
    const arr = Array.isArray(j) ? j : (j.items || j.materials || j.rows || null);
    const n = Array.isArray(arr) ? arr.length : (j && j.total != null ? j.total : null);
    return {ok: true, status: r.status, n};
  } catch (e) {
    return {ok: false, status: 'ERR'};
  }
}

(async () => {
  const out = [['视觉页', '分类(页面性质)', '服务状态', '命中端点', '返回', '12-05文档提及']];
  const stat = {};
  for (const r of rows) {
    const page = r[0];
    if (!page.startsWith('/page/')) continue;
    const slug = page.replace('/page/', '');
    const cands = ['page/' + slug, slug, 'page/' + camel(slug)];
    const ep = cands.find((c) => getSet.has(c.toLowerCase()));
    const inDoc = docText.includes('/page/' + slug) || docText.includes(slug);
    let state, hit = ep || '—', ret = '—';
    if (WIRED.has(page)) {
      state = 'W 今日已接线';
    } else if (hasFetch.get(page)) {
      state = 'E 前端已取数·待验收';
    } else if (ep) {
      const p = await probe(ep);
      if (p.ok && (p.n === null || p.n > 0)) { state = 'A 端点有数据·待接线'; ret = String(p.n ?? 'ok'); }
      else { state = 'B 端点空/异常·查源'; ret = String(p.status) + '/' + String(p.n); }
    } else {
      state = inDoc ? 'C 文档已登记缺口·按批次' : 'D 新缺口';
    }
    stat[state] = (stat[state] || 0) + 1;
    out.push([page, r[2] || '', state, hit, ret, inDoc ? '是' : '否']);
  }
  const csv = out.map((r) => r.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(',')).join('\n');
  fs.writeFileSync('tasknet/数据契约卡/总账-368页服务状态.csv', csv);
  console.log('页数:', out.length - 1);
  for (const [k, v] of Object.entries(stat).sort((a, b) => b[1] - a[1])) console.log('  ' + k + ': ' + v);
  fs.writeFileSync('/tmp/ledger-stat.json', JSON.stringify(stat, null, 1));
})();
