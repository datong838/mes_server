#!/usr/bin/env node
/**
 * match-pages-to-endpoints.cjs —— 全端点反查页面（2026-12-09）
 *
 * 之前的判定都是「按页面名猜端点」，会漏掉真正匹配的（如工单汇总靠 khddnr 才拿到品名）。
 * 这个脚本反过来做：先把所有 REST 端点的返回字段抓成字典，再拿 134 个页面的表格列去比对全部端点，
 * 输出「每页最匹配的前 3 个端点 + 覆盖率」。
 *
 * 输出：tasknet/数据契约卡/页面-端点全量匹配.csv
 */
const fs = require('fs');
const path = require('path');

const ROOT = '/Users/ddt/work/projects/aiagent/mrpmes';
const LEDGER = path.join(ROOT, 'tasknet/数据契约卡');
const API = 'http://127.0.0.1:8080/api/tnet';

const parseLine = (line) => {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (ch === ',' && !q) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur); return out.map((v) => v.trim());
};
const readCsv = (f) => {
  const p = path.join(LEDGER, f);
  if (!fs.existsSync(p)) return [];
  const lines = fs.readFileSync(p, 'utf8').trim().split('\n');
  const head = parseLine(lines[0]);
  return lines.slice(1).filter(Boolean).map((l) => {
    const c = parseLine(l); const r = {};
    head.forEach((h, i) => (r[h] = c[i] ?? ''));
    return r;
  });
};

// 端点清单：来自两处 CSV（页面端点映射的静态端点 + 无请求页候选）
const endpoints = new Set();
for (const f of ['页面端点映射.csv', '无请求页-端点候选.csv', '页面可接性判定.csv']) {
  for (const r of readCsv(f)) {
    const raw = r['可用端点'] || r['端点(静态)'] || '';
    for (const e of String(raw).split('|')) {
      const t = e.trim().replace(/^\/api\/tnet\//, '').replace(/\?.*$/, '');
      if (t && !t.includes('${')) endpoints.add(t);
    }
  }
}

const norm = (s) => String(s).toLowerCase().replace(/[\s/·（）()]/g, '');

async function fieldsOf(ep) {
  try {
    const res = await fetch(`${API}/${ep}?page=1&pageSize=1`);
    if (!res.ok) return null;
    const body = await res.json();
    if (body && body.code === 'NOT_FOUND') return null;
    const fields = new Set(Object.keys(body || {}).filter((k) => !['total', 'page', 'pageSize', 'note', 'summary', 'code', 'message'].includes(k)));
    const arrKey = Object.keys(body || {}).find((k) => Array.isArray(body[k]) && body[k].length && typeof body[k][0] === 'object');
    if (arrKey) Object.keys(body[arrKey][0]).forEach((k) => fields.add(k));
    const rows = arrKey ? body[arrKey].length : (Array.isArray(body?.items) ? body.items.length : 0);
    return { fields: [...fields], rows, ep };
  } catch { return null; }
}

// 列名 → 可能字段（宽松词典；只用于排序候选，最终必须人工核）
const DICT = [
  [/单号|编号|编码|单号|批号|工单|订单|合约|单据|料号/, /(no|code|id|num|batch|order|sku|key)$/i],
  [/名称|品名|物料|产品|客户|供应商|职务|姓名|服务/, /(name|title|product|customer|supplier|material|employee|service)/i],
  [/数量|入库|出库|产出|完成|产量|结存|库存|余额|持仓|手数|支数/, /(qty|quantity|amount|output|done|stock|balance|weight|kg|vol|lots?)/i],
  [/金额|单价|价格|均价|成本|费用|价差|盈亏|手续费|保证金/, /(price|amount|cost|fee|spread|money|value|pnl|margin)/i],
  [/日期|时间|交期|建档|需求日|期间|月份|报价日|开仓/, /(date|time|day|month|period|created|due|on$)/i],
  [/状态|判定|结果|审核/, /(status|state|flag|result|label|audit)/i],
  [/部门|车间|工序|工段|库位|仓库/, /(dept|department|workshop|process|loc|warehouse|station)/i],
  [/单位/, /(unit|uom)/i],
  [/次数|张数|条数|笔数|行数/, /(count|cnt|times|records|lines)/i],
  [/规格|型号|牌号|材质|定尺|色质|颜色/, /(spec|model|grade|type|color|length)/i],
  [/率|比例|占比|百分比/, /(rate|ratio|percent|pct|yield)/i],
];
function score(cols, fields) {
  if (!cols.length || !fields.length) return { hit: 0, detail: [] };
  const detail = [];
  for (const c of cols) {
    let hit = '';
    for (const [cn, fe] of DICT) if (cn.test(c)) { hit = fields.find((f) => fe.test(f)) || ''; if (hit) break; }
    if (!hit) {
      const nc = norm(c);
      hit = fields.find((f) => norm(f) === nc) || fields.find((f) => norm(f) && (nc.includes(norm(f)) || norm(f).includes(nc))) || '';
    }
    detail.push(`${c}${hit ? '→' + hit : '→—'}`);
    if (hit) detail.hit = (detail.hit || 0) + 1;
  }
  return { hit: detail.hit || 0, detail };
}

function columnsOf(file) {
  const abs = path.join(ROOT, file);
  if (!fs.existsSync(abs)) return [];
  const src = fs.readFileSync(abs, 'utf8');
  const ths = [...src.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)]
    .map((m) => m[1].replace(/<[^>]+>/g, '').replace(/\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return [...new Set(ths)].filter((t) => !/^(操作|动作|详情|查看|编辑|删除|选行|选)$/.test(t));
}

(async () => {
  console.error(`端点清单 ${endpoints.size} 个，开始抓字段…`);
  const dict = [];
  let i = 0;
  for (const ep of endpoints) {
    i++;
    const f = await fieldsOf(ep);
    if (f && f.fields.length) dict.push(f);
    if (i % 20 === 0) console.error(`  ${i}/${endpoints.size}`);
  }
  console.error(`有字段的端点 ${dict.length} 个`);

  const pages = readCsv('未接线134页处置.csv');
  const out = [];
  for (const p of pages) {
    const cols = columnsOf(p['组件文件']);
    if (cols.length < 3) continue;               // 少于 3 列的页不参与（卡片/单值页）
    const ranked = dict
      .map((d) => { const s = score(cols, d.fields); return { ep: d.ep, rows: d.rows, hit: s.hit, cov: s.hit / cols.length, detail: s.detail.join(' ') }; })
      .filter((x) => x.hit > 0)
      .sort((a, b) => b.cov - a.cov || b.rows - a.rows)
      .slice(0, 3);
    if (!ranked.length) continue;
    out.push({
      page: p['页面'],
      kind: p['类型'],
      colCount: cols.length,
      best: ranked[0],
      second: ranked[1] || null,
      third: ranked[2] || null,
    });
  }
  out.sort((a, b) => b.best.cov - a.best.cov);

  const head = ['页面', '页面类型', '列数', '最佳端点', '端点行数', '对上列数', '覆盖率', '逐列对照', '次佳端点', '次佳覆盖率'];
  const csv = [head, ...out.map((r) => [
    r.page, r.kind, r.colCount, r.best.ep, r.best.rows, r.best.hit, r.best.cov.toFixed(2), r.best.detail,
    r.second ? r.second.ep : '', r.second ? r.second.cov.toFixed(2) : '',
  ])].map((l) => l.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
  fs.writeFileSync(path.join(LEDGER, '页面-端点全量匹配.csv'), csv + '\n');

  console.log(`\n参与比对 ${out.length} 页；覆盖率 ≥0.5 的：${out.filter((r) => r.best.cov >= 0.5).length} 页`);
  for (const r of out.filter((x) => x.best.cov >= 0.4).slice(0, 20)) {
    console.log(`${r.best.cov.toFixed(2)} ${r.page.padEnd(32)} ${r.best.ep.padEnd(34)} rows=${r.best.rows} 列${r.best.hit}/${r.colCount}`);
  }
})();
