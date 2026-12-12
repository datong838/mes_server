#!/usr/bin/env node
/**
 * 逐页对齐台账（378 页 × 4 轴）：视觉稿路由索引 × 今日数据总账 × 版式/7层/写路径空位。
 *
 * 为什么要有这份：12-06 的《逐页检查手册》要求「每页检查结果记入《逐页对齐台账》」，
 * 但这份台账一直没建，导致 7 层检查做了什么、还剩什么没有落账（问题台账 G-2）。
 *
 * 输入
 *   1) 视觉稿：docs/产品视觉交互设计/交互原型/路由与组件索引.json（378 条，含 tabs/folds/blocks）
 *   2) 数据轴：tasknet/数据契约卡/总账-368页服务状态.csv（419 个 /page/* 路由的分类）
 * 输出
 *   tasknet/数据契约卡/逐页对齐台账-378.csv
 *
 * 轴含义
 *   数据   ：总账分类（W 已接线 / E 已取数 / A 名同义异 / B 端点空 / C 已登记 / D 未命中）
 *   版式   ：整页高度与视觉稿比对（12-07 记录 340/378 对齐，余 38 页未齐，逐页清单待重跑）
 *   7层    ：视觉稿逐页检查手册 7 层（结构/区块/字段/组件/联动/CSS/全站组件）
 *   写路径 ：页面里的提交/审核/保存点下去能不能真落库（12-04 §9 曾有 12 页必失败）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const IDX = path.join(ROOT, 'docs/产品视觉交互设计/交互原型/路由与组件索引.json');
const LEDGER = path.join(ROOT, 'tasknet/数据契约卡/总账-368页服务状态.csv');
const OUT = path.join(ROOT, 'tasknet/数据契约卡/逐页对齐台账-378.csv');

// 已完成项（来源：12-06 批次1/批次2 + 12-07 像素对齐记录 + 12-08 今日接线）
const SEVEN_LAYER_DONE = {
  workbench: '已过(6轮)',
  messages: '已过(批次1)',
  collaboration: '已过(批次1)',
  'customer-demand': '部分(批次2·仅域首页)',
};
const WIRED = {
  'purchase-order': '只读+写已验',
  'material-consumption': '只读已验',
  'stock-ledger': '只读已验',
  'cost-monthly': '只读已验',
  'aux-material': '只读已验',
  'operation-log': '只读已验',
  'shared-tasks': '读+写状态已验',
};

function readLedger() {
  const map = new Map();
  const lines = fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean);
  for (const line of lines.slice(1)) {
    const cols = line.split('","').map((c) => c.replace(/^"|"$/g, ''));
    map.set(cols[0], { kind: cols[1], status: cols[2], endpoint: cols[3] });
  }
  return map;
}

const idx = JSON.parse(fs.readFileSync(IDX, 'utf8'));
const routes = Array.isArray(idx) ? idx : idx.routes || Object.values(idx)[0];
const ledger = readLedger();

const head = [
  '路由',
  '标题',
  '视觉稿tabs',
  '视觉稿folds',
  '视觉稿blocks',
  '数据轴',
  '版式高度',
  '7层检查',
  '写路径',
  '备注',
];
const out = [head.join(',')];

let miss = 0;
for (const r of routes.sort((a, b) => String(a.route).localeCompare(String(b.route)))) {
  const key = '/page/' + r.route;
  const hit = ledger.get(key);
  if (!hit) miss += 1;
  const steps = r.steps || {};
  const wired = WIRED[r.route];
  const seven = SEVEN_LAYER_DONE[r.route] || '未查';
  const row = [
    '/' + r.route,
    r.title || '',
    (steps.tabs || []).length,
    (steps.folds || []).length,
    (steps.blocks || []).length,
    hit ? hit.status : '—(总账无此路由)',
    wired ? '已对齐' : '未验',
    seven,
    wired || '未盘',
    wired ? '2026-12-08 接线/验收' : '',
  ];
  out.push(row.map((v) => `"${String(v).replace(/"/g, "'")}"`).join(','));
}

fs.writeFileSync(OUT, out.join('\n') + '\n');

const s = (name) => out.slice(1).filter((l) => l.includes(`"${name}"`)).length;
console.log(`台账：${routes.length} 页 → ${OUT}`);
console.log(`  7层已过/部分：${out.slice(1).filter((l) => !l.includes('"未查"')).length} 页`);
console.log(`  数据轴 W 已接线：${s('W 今日已接线')} 页`);
console.log(`  总账未覆盖路由：${miss} 页`);
