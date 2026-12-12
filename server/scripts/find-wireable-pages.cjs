/* 找「后端端点已存在且有数据」的 D 类页面（只差前端接线）
 * 用法：node cloud/server/scripts/find-wireable-pages.cjs
 * 依赖：/tmp/routes-backend.txt（由 audit-endpoint-coverage 流程生成）
 */
const fs = require('fs');
const REST = 'http://127.0.0.1:8080/api/tnet/';

const be = fs.readFileSync('/tmp/routes-backend.txt', 'utf8').split('\n').map(s => s.trim()).filter(Boolean);
const getSet = new Set(be.filter(l => l.startsWith('GET ')).map(l => l.slice(4).trim().toLowerCase()));

const rows = fs.readFileSync('tasknet/数据契约卡/三分类-页面性质.csv', 'utf8')
  .split(/\r?\n/).slice(1).filter(Boolean).map(l => l.split(',').map(s => s.trim()));

const camel = (slug) => slug.split('-').map((w, i) => i ? w[0].toUpperCase() + w.slice(1) : w).join('');

async function probe(p) {
  try {
    const r = await fetch(REST + p + (p.includes('?') ? '&' : '?') + 'page=1&pageSize=2', { signal: AbortSignal.timeout(12000) });
    if (!r.ok) return { status: r.status, n: null };
    const j = await r.json();
    const arr = Array.isArray(j) ? j : (j.items || j.materials || j.rows || j.list || null);
    return { status: r.status, n: Array.isArray(arr) ? arr.length : null, body: JSON.stringify(j).slice(0, 120) };
  } catch (e) { return { status: 'ERR', n: null }; }
}

(async () => {
  const d = rows.filter(r => r[2] && r[2].startsWith('D'));
  const hits = [];
  for (const r of d) {
    const slug = r[0].replace('/page/', '');
    const cands = ['page/' + slug, slug, 'page/' + camel(slug)];
    const match = cands.find(c => getSet.has(c.toLowerCase()));
    if (!match) continue;
    const res = await probe(match);
    if (res.n && res.n > 0) hits.push({ page: r[0], ep: match, n: res.n });
  }
  console.log('D 类页数:', d.length, '| 端点存在且有数据:', hits.length);
  for (const h of hits) console.log('  ✓', h.page.padEnd(34), '→', h.ep, '(' + h.n + ' 条)');
})();
