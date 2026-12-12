#!/usr/bin/env node
/**
 * judge-page-fit.cjs —— 「列不动只换数据」可行性判定（2026-12-08）
 *
 * 背景：有些页可以只换数据不动版式（如铝价页：7 列里 5 列有源），
 *      有些页换了就是 1/10 有值的空表（如工单汇总：端点只有 工单号/产出kg/报工次数）。
 *      逐页试错代价高，这里一次性算「页面列 ↔ 端点字段」的覆盖率，给出判定。
 *
 * 判定口径（覆盖率的分子按"业务列"算，操作列/索引列不计）：
 *   coverage >= 0.5  → 可直接接（列不动，无源列标「来源缺失」）
 *   0.2 <= c < 0.5   → 补字段再接（端点能补 join 就补，补不了明确标缺失）
 *   c < 0.2          → 不接（保持版式样张 + 提示条），并记原因
 *   无端点           → 无源
 *
 * 输出：tasknet/数据契约卡/页面可接性判定.csv
 */
const fs = require('fs');
const path = require('path');

const ROOT = '/Users/ddt/work/projects/aiagent/mrpmes';
const LEDGER = path.join(ROOT, 'tasknet/数据契约卡');
const API = 'http://127.0.0.1:8080/api/tnet';

// 简易 CSV 解析（支持引号内逗号；表头有无引号都能吃）
const parseLine = (line) => {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q;
    } else if (ch === ',' && !q) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((v) => v.trim());
};
const readCsv = (f) => {
  const text = fs.readFileSync(path.join(LEDGER, f), 'utf8').trim().split('\n');
  const head = parseLine(text[0]);
  return text.slice(1).filter(Boolean).map((line) => {
    const cells = parseLine(line);
    const row = {};
    head.forEach((h, i) => (row[h] = cells[i] ?? ''));
    return row;
  });
};

// 页面里的表头列（<th>文本），排除空列与纯操作列
// 注意：<th> 里可能嵌 JSX（{...}），先剥标签再取文字，否则会漏列导致覆盖率虚高。
const OPS = /^(操作|动作|详情|查看|编辑|删除|打印|导出)$/;
function columnsOf(file) {
  const abs = path.join(ROOT, file);
  if (!fs.existsSync(abs)) return null;
  const src = fs.readFileSync(abs, 'utf8');
  const ths = [...src.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)]
    .map((m) => m[1].replace(/<[^>]+>/g, '').replace(/\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return [...new Set(ths)].filter((t) => !OPS.test(t));
}

// 端点返回的字段集合（取一条 item 的 key + 顶层 key）
async function fieldsOf(ep) {
  const url = `${API}/${ep}?page=1&pageSize=1`;
  try {
    const res = await fetch(url);
    if (!res.ok) return { ok: false, fields: [], note: `HTTP ${res.status}` };
    const body = await res.json();
    const fields = new Set(Object.keys(body || {}));
    const arrKey = Object.keys(body || {}).find((k) => Array.isArray(body[k]) && body[k].length && typeof body[k][0] === 'object');
    if (arrKey) Object.keys(body[arrKey][0]).forEach((k) => fields.add(k));
    return { ok: true, fields: [...fields], arrKey: arrKey || '' };
  } catch (e) {
    return { ok: false, fields: [], note: (e && e.message) || 'fetch failed' };
  }
}

// 列名 → 可能对应的字段名（中英对照 + 模糊）
const DICT = [
  [/库位|编码|编号|单号|批号|工单|订单|物料码|料号/, /(code|no|id|num|key|batch|order|sku|mo)/i],
  [/名称|品名|物料|产品|客户|供应商|职务|岗位|人员|姓名/, /(name|title|product|customer|supplier|material|employee|person)/i],
  [/数量|入库量|出库量|产出|完成|产量|结存|库存|余额/, /(qty|quantity|amount|output|done|stock|balance|weight|kg|ton)/i],
  [/金额|单价|价格|均价|成本|费用|价差/, /(price|amount|cost|fee|spread|money|value)/i],
  [/日期|时间|交期|建档|需求日|期间|月份|年月/, /(date|time|day|month|period|created|due)/i],
  [/状态|判定|结果/, /(status|state|flag|result|label)/i],
  [/部门|车间|工序|工段/, /(dept|department|workshop|process|op)/i],
  [/单位/, /(unit|uom)/i],
  [/次数|张数|条数|笔数|单据/, /(count|cnt|times|records|doc)/i],
  [/规格|型号|牌号|材质/, /(spec|model|grade|type)/i],
  [/比例|率|占比|百分比/, /(rate|ratio|percent|pct)/i],
];
const norm = (s) => String(s).toLowerCase().replace(/[\s/·（）()]/g, '');
function matchColumn(col, fields) {
  const nf = fields.map(norm);
  for (const [cn, fe] of DICT) {
    if (cn.test(col)) {
      const hit = fields.find((f) => fe.test(f));
      if (hit) return hit;
    }
  }
  // 兜底：列名的英文直译在字段里出现过
  return fields.find((f) => nf.includes(norm(f)) && norm(f) && norm(col).includes(norm(f))) || '';
}

(async () => {
  const cand = readCsv('无请求页-端点候选.csv');
  const map = readCsv('页面端点映射.csv');
  const byPage = new Map(map.map((r) => [r['页面'], r]));

  const out = [];
  for (const c of cand) {
    const page = c['页面'];
    const ep = c['可用端点'];
    const m = byPage.get(page);
    if (!m) {
      out.push({ page, file: '', ep, cols: 0, fields: 0, matched: 0, coverage: '', verdict: 'NOFILE', detail: '' });
      continue;
    }
    const cols = columnsOf(m['组件文件']);
    if (cols == null) {
      out.push({ page, file: m['组件文件'], ep, cols: 0, fields: 0, matched: 0, coverage: '', verdict: 'NOFILE', detail: '' });
      continue;
    }
    if (!ep) {
      out.push({ page, file: m['组件文件'], ep: '', cols: cols.length, fields: 0, matched: 0, coverage: '0.00', verdict: 'NO-ENDPOINT', detail: cols.join('|') });
      continue;
    }
    const f = await fieldsOf(ep);
    const hit = cols.map((col) => ({ col, field: matchColumn(col, f.fields) }));
    const matched = hit.filter((h) => h.field).length;
    const coverage = cols.length ? matched / cols.length : 0;
    const verdict = coverage >= 0.5 ? 'DIRECT' : coverage >= 0.2 ? 'PATCH' : 'NO-FIT';
    out.push({
      page, file: m['组件文件'], ep, cols: cols.length, fields: f.fields.length, matched,
      coverage: coverage.toFixed(2), verdict,
      detail: hit.map((h) => `${h.col}${h.field ? '→' + h.field : '→—'}`).join(' '),
    });
    process.stderr.write(`${verdict.padEnd(11)} ${page.padEnd(34)} ${matched}/${cols.length} ${ep}\n`);
  }

  const head = ['页面', '组件文件', '可用端点', '页面列数', '端点字段数', '对上列数', '覆盖率', '判定', '逐列对照'];
  const csv = [head, ...out.map((r) => [r.page, r.file, r.ep, r.cols, r.fields, r.matched, r.coverage, r.verdict, r.detail])]
    .map((line) => line.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))
    .join('\n');
  fs.writeFileSync(path.join(LEDGER, '页面可接性判定.csv'), csv + '\n');

  const tally = out.reduce((a, r) => ((a[r.verdict] = (a[r.verdict] || 0) + 1), a), {});
  console.log('\n判定分布:', JSON.stringify(tally));
  console.log('DIRECT:', out.filter((r) => r.verdict === 'DIRECT').map((r) => `${r.page}(${r.coverage})`).join(' ') || '(无)');
  console.log('PATCH :', out.filter((r) => r.verdict === 'PATCH').map((r) => `${r.page}(${r.coverage})`).join(' ') || '(无)');
})();
