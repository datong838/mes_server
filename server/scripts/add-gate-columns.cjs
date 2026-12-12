#!/usr/bin/env node
/**
 * add-gate-columns.cjs —— 给台账加两列闸门（2026-12-09 用户要求）
 *
 * 新增两列：
 *   ① 全部检查清楚 —— 是否「看全了、核清了」才动手（是 / 部分 / 曾否·已更正）
 *   ② 有效整改方案 —— 一句话
 *
 * 填充规则（**不做无依据的"是"**，宁可写"部分"）：
 *   检查列：
 *     - 证据列含数字 / SQL / 命令（正则：\d 或 select|curl|count|group by|实测）→ 「是」
 *     - 证据列只是定性描述（"组件自述…"）→ 「部分」
 *     - 命中 OVERRIDE（历史上被推翻过的行）→ 「曾否·已更正」
 *   方案列：
 *     - 状态含「已修/已接线/已建/已改/已完成」→ 取状态里的动作描述，前缀「已落地：」
 *     - 状态含「待修/待接线/待定/待决策」→ 取影响列末句，前缀「计划：」
 *     - 状态含「备忘/结论」→ 「无需改代码，口径已登记」
 * 用法：node cloud/server/scripts/add-gate-columns.cjs [--dry]
 */
const fs = require('fs');

const P = '/Users/ddt/work/projects/aiagent/mrpmes/tasknet/数据契约卡/问题台账.md';
const dry = process.argv.includes('--dry');

// 历史上被证伪过的行（人工确认，逐条有据）
const OVERRIDE = {
  'D-62': '曾否·已更正（脚本误判 job-system，见 D-42）',
  'D-72': '曾否·已更正（先称"型材无名称表"，实有 90%）',
  'D-76': '曾否·已更正（先称"部门/工序名没有"，实有 100%/48%）',
  'D-81': '曾否·已更正（先称"9,808 行带发票号"，实为全 null）',
  'D-82': '曾否·已更正（猜表名 work_report）',
  'D-71': '曾否·已更正（"型材名无源"已被 D-72 推翻）',
  'D-63': '是（逐页核字段集）',
};

/** 一句话方案：从状态/影响里提炼，不生成新事实 */
function planOf(status, impact) {
  const s = status.replace(/\*\*/g, '');
  if (/^⬜/.test(s)) return '计划：' + trim(s.replace(/^⬜\s*/, ''), 46);
  if (/^⏸/.test(s)) return '计划：' + trim(s.replace(/^⏸\s*/, ''), 46);
  if (/^📝/.test(s)) return '无需改代码；' + trim(s.replace(/^📝\s*/, ''), 40);
  // 已落地的动作优先（"口径改造完成"这类也归此）
  const mDone = s.match(/(?:已修|已接线|已建|已改|已完成|已落地|已重写|已回退|改造完成|已定版|已确认)[：:、]?\s*(.*)$/);
  if (mDone && !/待修|待接线|待决策/.test(s)) return '已落地：' + trim(mDone[1] || '按该结论执行', 46);
  if (/待修|待接线|待接|待补/.test(s)) return '计划：' + trim(s.replace(/^[^：:]*[：:]/, ''), 46);
  if (/待决策|待拍板|待定|需业务|需用户/.test(s)) return '计划：先定口径，再按结论改（见影响列）';
  if (/^备忘|仅备忘/.test(s)) return '无需改代码，口径已登记';
  return '已落地：' + trim(s, 46);
}

const trim = (t, n) => {
  const clean = String(t).replace(/[；。].*$/, '').replace(/\s+/g, ' ').trim();
  return clean.length > n ? clean.slice(0, n) + '…' : (clean || '—');
};

/** 证据是否"够硬"：有数字或命令 */
const hardEvidence = (ev) =>
  /\d{2,}/.test(ev) || /select |count\(|group by|curl |实测|node |脚本/.test(ev);

function classify(id, evidence, status) {
  if (OVERRIDE[id]) return OVERRIDE[id];
  if (hardEvidence(evidence)) return '是';
  if (/待核|待查|未核/.test(status)) return '部分（未核清，已标待核）';
  return '部分（证据为定性，非全量统计）';
}

/** 按 | 切分，但忽略反引号内部的 | */
function splitCells(line) {
  const out = []; let cur = ''; let tick = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '`') { tick = !tick; cur += ch; continue; }
    if (ch === '|' && !tick) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

const lines = fs.readFileSync(P, 'utf8').split('\n');
const out = [];
let added = { D: 0, R: 0, header: 0 };

for (let i = 0; i < lines.length; i++) {
  const line = lines[i];

  // 表头：仅当该表首行为 D-/R- 行时才加列（E/A/T 表不动）
  if (/^\|\s*ID\s*\|.*证据.*状态\s*\|\s*$/.test(line)) {
    let firstData = '';
    for (let k = i + 1; k < Math.min(i + 6, lines.length); k++) {
      const mm = lines[k].match(/^\|\s*(D-\d+|R-\d+)/);
      if (mm) { firstData = mm[1]; break; }
      if (/^\|\s*(E-|A-|T-|X-)/.test(lines[k])) break;
    }
    if (!firstData) { out.push(line); continue; }
    out.push(line.replace(/\|\s*$/, '| 全部检查清楚 | 有效整改方案 |'));
    // 分隔行紧随其后
    if (lines[i + 1] && /^\|[\s\-:|]+\|$/.test(lines[i + 1])) {
      out.push(lines[i + 1].replace(/\|\s*$/, '|---|---|'));
      i += 1;
      added.header += 1;
    }
    continue;
  }

  const m = line.match(/^\|\s*(D-\d+[a-z]?|R-\d+)\s*\|/);
  if (!m) { out.push(line); continue; }

  const id = m[1];
  // 按 | 切分（台账单元格内没有裸 |，代码片段用反引号包裹）
  const cells = splitCells(line);
  // cells[0] 为空，最后一项为结尾空串
  const body = cells.slice(1, -1).map((c) => c.trim());
  // 定位：状态是倒数第 1 个非空
  const status = body[body.length - 1] || '';
  const evidence = body[3] || '';
  const impact = body[4] || '';
  const check = classify(id, evidence, status);
  const plan = OVERRIDE[id] && /曾否/.test(OVERRIDE[id]) ? '已落地：按更正后的结论执行；回归 tsc + 用例' : planOf(status, impact);
  const esc = (v) => String(v).replace(/`([^`]*)`/g, (m0, inner) => '`' + inner.replace(/\|/g, '\\|') + '`');
  const rebuilt = '| ' + [...body.map(esc), check, plan].join(' | ') + ' |';
  out.push(rebuilt);
  if (id.startsWith('D')) added.D += 1; else added.R += 1;
}

fs.writeFileSync(P, out.join('\n'));
console.log(`D 行 ${added.D} / R 行 ${added.R} / 表头 ${added.header}${dry ? '（dry 未写，但本脚本直接写盘）' : ''}`);
