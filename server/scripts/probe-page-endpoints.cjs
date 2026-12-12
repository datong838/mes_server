#!/usr/bin/env node
/**
 * 无请求页面 → 端点可用性批量探测（2026-12-08，总账 ⑥「成批核映射」）
 *
 * 问题：146 个非设计件页面一行请求都没有，靠名字猜端点会错（D-27 就是这么错的）。
 * 做法：对每个页面 slug 生成若干命名变体，逐个真打（GET，pageSize=1），
 *      记录 200 且返回非空的候选，供人工/后续 triage 用——**这只是候选，不是结论**。
 *
 * 输出：tasknet/数据契约卡/无请求页-端点候选.csv
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const MAP = path.join(ROOT, 'tasknet/数据契约卡/页面端点映射.csv');
const OUT = path.join(ROOT, 'tasknet/数据契约卡/无请求页-端点候选.csv');
const BASE = process.env.MES_API ?? 'http://127.0.0.1:8080/api/tnet';

const toCamel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

function variants(slug) {
  const camel = toCamel(slug);
  const set = new Set([
    `page/${slug}`,
    `page/${camel}`,
    slug,
    camel,
    `${slug}/list`,
    `${camel}/list`,
    `page/${slug}/list`,
  ]);
  return [...set];
}

async function probe(url) {
  try {
    const r = await fetch(`${BASE}/${url}?page=1&pageSize=1`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return null;
    const j = await r.json();
    const keys = Object.keys(j || {});
    const arrKey = keys.find((k) => Array.isArray(j[k]) && !['messages', 'warnings', 'errors'].includes(k));
    const n = arrKey ? j[arrKey].length : null;
    const total = typeof j.total === 'number' ? j.total : null;
    return { keys: keys.slice(0, 8).join('/'), arrKey, n, total };
  } catch {
    return null;
  }
}

(async () => {
  const lines = fs.readFileSync(MAP, 'utf8').trim().split('\n').slice(1);
  const pages = lines
    .map((l) => {
      const c = l.split('","').map((v) => v.replace(/^"|"$/g, ''));
      return { page: c[0], design: c[3], has: c[5] };
    })
    .filter((r) => r.has === 'N' && !r.design);

  console.log('无请求且非设计件页面：', pages.length);
  const rows = [];
  for (const p of pages) {
    const slug = p.page.replace('/page/', '');
    const hits = [];
    for (const v of variants(slug)) {
      const res = await probe(v);
      if (res) hits.push({ url: v, ...res });
    }
    rows.push({ page: p.page, hits });
    const tag = hits.length ? `✓ ${hits.map((h) => `${h.url}(total=${h.total ?? h.n})`).join(' | ')}` : '○';
    if (hits.length) console.log(p.page, tag);
  }

  const head = ['页面', '可用端点', '返回键', '数组键', '本页条数', 'total'];
  const csv = [head.join(',')].concat(
    rows.flatMap((r) =>
      r.hits.length
        ? r.hits.map((h) =>
            [r.page, h.url, h.keys, h.arrKey || '', h.n ?? '', h.total ?? '']
              .map((v) => `"${String(v).replace(/"/g, "'")}"`)
              .join(','),
          )
        : [[r.page, '', '', '', '', ''].map((v) => `"${v}"`).join(',')],
    ),
  );
  fs.writeFileSync(OUT, csv.join('\n') + '\n');
  const withHit = rows.filter((r) => r.hits.length).length;
  console.log(`\n有候选端点：${withHit}/${rows.length} → ${OUT}`);
})();
