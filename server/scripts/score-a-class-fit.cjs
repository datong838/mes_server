/* A 类 63 页的「页面列 ↔ 端点字段」匹配度评分（2026-12-08）
 *
 * 目的：A 类只是「有个同名端点且有数据」，不等于形状对得上。
 *       本脚本用一张中→英词表把页面表头映射到端点字段，算覆盖率，排出可接线优先级。
 *       只做初筛，最终仍需逐页看语义（12-05 已交付的页也在此列）。
 *
 * 输入：tasknet/数据契约卡/总账-368页服务状态.csv（状态=A 的行）
 * 输出：控制台 Top 列表 + tasknet/数据契约卡/A类匹配度-20261208.csv
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'client/renderer/src');
const REST = 'http://127.0.0.1:8080/api/tnet/';

// 表头中文 → 端点字段关键词（命中任一即算匹配）
const LEX = {
  单号: ['no', 'code', 'id', 'doc', 'order'],
  编号: ['no', 'code', 'id'],
  单据: ['no', 'doc', 'id'],
  时间: ['at', 'date', 'time', 'created'],
  日期: ['date', 'at', 'day'],
  期间: ['period', 'month', 'date'],
  数量: ['qty', 'quantity', 'count', 'num'],
  支数: ['count', 'qty', 'quantity', 'stick'],
  吨: ['kg', 'weight', 'qty', 'quantity'],
  金额: ['amount', 'money', 'je', 'total'],
  单价: ['price', 'unitprice'],
  价格: ['price'],
  状态: ['status', 'state'],
  客户: ['customer', 'kh'],
  供应商: ['supplier', 'partner', 'gys'],
  物料: ['material', 'item', 'sku', 'wl'],
  产品: ['product', 'item', 'material'],
  规格: ['spec', 'size', 'model'],
  材质: ['grade', 'material', 'category'],
  类别: ['category', 'type', 'kind', 'class'],
  名称: ['name'],
  操作人: ['operator', 'person', 'by', 'user', 'actor', 'handler'],
  车间: ['dept', 'shop', 'workshop'],
  部门: ['dept', 'department'],
  仓库: ['warehouse', 'wh', 'store', 'location'],
  批次: ['batch', 'lot', 'ph'],
  工单: ['workorder', 'order', 'prj'],
  订单: ['order'],
  作业令: ['workorder', 'order', 'no'],
  交期: ['due', 'delivery', 'eta'],
  完成: ['finish', 'done', 'output', 'qty'],
  计划: ['plan', 'planned'],
  差异: ['diff', 'variance', 'gap'],
  占比: ['rate', 'ratio', 'share', 'pct'],
  良率: ['yield', 'rate'],
  成品率: ['yield', 'rate'],
  备注: ['note', 'remark', 'memo'],
  说明: ['note', 'remark', 'desc'],
  原因: ['reason', 'note'],
  单位: ['uom', 'unit'],
  进度: ['progress', 'rate', 'percent'],
};

const FILE_INDEX = (() => {
  const map = new Map();
  (function walk(d) {
    for (const e of fs.readdirSync(d, {withFileTypes: true})) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { if (!full.includes('node_modules')) walk(full); }
      else if (/\.tsx$/.test(e.name) && !map.has(e.name)) map.set(e.name, full);
    }
  })(SRC);
  return map;
})();

function headersOf(file) {
  const p = FILE_INDEX.get(file);
  if (!p || !fs.existsSync(p)) return [];
  const s = fs.readFileSync(p, 'utf8');
  const hs = [...s.matchAll(/<th[^>]*>([^<]{1,20})<\/th>/g)].map((m) => m[1].trim()).filter(Boolean);
  return [...new Set(hs)];
}

function keysOf(ep) {
  return fetch(REST + ep + '?page=1&pageSize=1', {signal: AbortSignal.timeout(12000)})
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      if (!j) return [];
      const a = Array.isArray(j) ? j : (j.items || j.materials || j.rows || j.records || []);
      return a[0] ? Object.keys(a[0]) : [];
    })
    .catch(() => []);
}

function match(head, keys) {
  const lex = Object.entries(LEX).find(([zh]) => head.includes(zh))?.[1] || [];
  if (!lex.length) return false;
  return keys.some((k) => lex.some((t) => k.toLowerCase().includes(t)));
}

(async () => {
  const rows = fs.readFileSync(path.join(ROOT, 'tasknet/数据契约卡/总账-368页服务状态.csv'), 'utf8')
    .split(/\r?\n/).slice(1).filter(Boolean).map((l) => l.split(',').map((s) => s.replace(/^"|"$/g, '')));
  const out = [['页面', '端点', '表头数', '命中数', '覆盖率', '未命中表头', '端点字段']];
  const scored = [];
  for (const r of rows) {
    if (!r[2] || !r[2].startsWith('A')) continue;
    const [, , , ep] = [r[0], r[1], r[2], r[3]];
    const comp = rows.find((x) => x[0] === r[0])?.[1] || '';
    // 组件文件名从三分类 CSV 拿更准
    const tri = fs.readFileSync(path.join(ROOT, 'tasknet/数据契约卡/三分类-页面性质.csv'), 'utf8')
      .split(/\r?\n/).find((l) => l.startsWith(r[0] + ',')) || '';
    const file = tri.split(',')[5] ? tri.split(',')[5].trim() : '';
    const hs = headersOf(file);
    const keys = await keysOf(ep);
    if (!hs.length || !keys.length) { scored.push({page: r[0], ep, cov: 0, hit: 0, total: hs.length, miss: hs.join('/'), keys: keys.join(' ')}); continue; }
    const miss = hs.filter((h) => !match(h, keys));
    const hit = hs.length - miss.length;
    scored.push({page: r[0], ep, cov: Math.round((hit / hs.length) * 100), hit, total: hs.length, miss: miss.join('/'), keys: keys.join(' ')});
  }
  scored.sort((a, b) => b.cov - a.cov || b.total - a.total);
  for (const s of scored) out.push([s.page, s.ep, s.total, s.hit, s.cov + '%', s.miss, s.keys]);
  fs.writeFileSync(path.join(ROOT, 'tasknet/数据契约卡/A类匹配度-20261208.csv'),
    out.map((r) => r.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(',')).join('\n'));
  console.log('A 类页数:', scored.length);
  console.log('高匹配(≥70%) 前 15：');
  for (const s of scored.filter((x) => x.cov >= 70).slice(0, 15)) {
    console.log('  ' + String(s.cov).padStart(3) + '%  ' + s.page.padEnd(38) + '→ ' + s.ep + '  (' + s.hit + '/' + s.total + ')');
  }
})();
